import { CardDef, getCard, getRealmForTrophies, scaleStat, getChestUnlockSeconds } from '../gameData';
import { supabaseAdmin } from '../supabase';

export interface BattlePlayerInit {
  userId: string;
  username: string;
  level: number;
  trophies: number;
  deckCardIds: string[]; // 14 cards
  cardLevels: Record<string, number>;
  send: (event: string, payload: unknown) => void;
}

interface ActiveUnit {
  id: number;
  owner: 1 | 2;
  cardId: string;
  name: string;
  element: string;
  lane: 0 | 1 | 2;
  x: number; // 0.0 (P1 Fortress) -> 20.0 (P2 Fortress)
  hp: number;
  maxHp: number;
  damage: number;
  attackSpeed: number;
  moveSpeed: number;
  attackRange: number;
  isFlying: boolean;
  targetsAir: boolean;
  splashRadius: number;
  abilityKey: string;
  colorHex: string;
  attackCooldown: number;
  slowTimer: number;
  isAttacking: boolean;
}

interface PlayerRuntime {
  side: 1 | 2;
  userId: string;
  username: string;
  level: number;
  trophies: number;
  fortressHp: number;
  fortressMaxHp: number;
  mana: number;
  hand: string[]; // 4 cards
  drawQueue: string[]; // remaining 10 cards
  cardLevels: Record<string, number>;
  send: (event: string, payload: unknown) => void;
}

const FIELD_LENGTH = 20.0;
const TICK_MS = 50; // 20 ticks/sec
const MATCH_DURATION_SEC = 180;
const MANA_SURGE_START_SEC = 120; // Last 60s = 2x mana!

function shuffle<T>(arr: T[]): T[] {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

export class BattleMatch {
  public readonly matchId: string;
  public readonly mode: 'ranked' | 'friendly';
  public readonly realmId: number;
  public readonly realmName: string;

  private p1: PlayerRuntime;
  private p2: PlayerRuntime;
  private units: ActiveUnit[] = [];
  private nextUnitId = 1;
  private elapsedSec = 0;
  private ended = false;
  private tickHandle?: NodeJS.Timeout;
  private snapshotCounter = 0;
  private onFinishCallback: (matchId: string) => void;

  constructor(
    matchId: string,
    mode: 'ranked' | 'friendly',
    p1Init: BattlePlayerInit,
    p2Init: BattlePlayerInit,
    onFinish: (matchId: string) => void
  ) {
    this.matchId = matchId;
    this.mode = mode;
    this.onFinishCallback = onFinish;

    const avgTrophies = Math.round((p1Init.trophies + p2Init.trophies) / 2);
    const realm = getRealmForTrophies(avgTrophies);
    this.realmId = realm.id;
    this.realmName = realm.name;

    this.p1 = this.createPlayerRuntime(1, p1Init, realm.fortress_hp);
    this.p2 = this.createPlayerRuntime(2, p2Init, realm.fortress_hp);
  }

  private createPlayerRuntime(side: 1 | 2, init: BattlePlayerInit, realmBaseHp: number): PlayerRuntime {
    const deck = shuffle(init.deckCardIds);
    const fortressMaxHp = realmBaseHp + (init.level - 1) * 120;
    return {
      side,
      userId: init.userId,
      username: init.username,
      level: init.level,
      trophies: init.trophies,
      fortressHp: fortressMaxHp,
      fortressMaxHp,
      mana: 4.0,
      hand: deck.slice(0, 4),
      drawQueue: deck.slice(4),
      cardLevels: init.cardLevels,
      send: init.send
    };
  }

  public start(): void {
    const basePayload = {
      matchId: this.matchId,
      mode: this.mode,
      realmId: this.realmId,
      realmName: this.realmName,
      durationSec: MATCH_DURATION_SEC,
      fieldLength: FIELD_LENGTH
    };

    this.p1.send('battle_start', {
      ...basePayload,
      yourSide: 1,
      you: { username: this.p1.username, level: this.p1.level, trophies: this.p1.trophies, fortressMaxHp: this.p1.fortressMaxHp },
      opponent: { username: this.p2.username, level: this.p2.level, trophies: this.p2.trophies, fortressMaxHp: this.p2.fortressMaxHp },
      hand: this.p1.hand,
      nextCard: this.p1.drawQueue[0] || ''
    });

    this.p2.send('battle_start', {
      ...basePayload,
      yourSide: 2,
      you: { username: this.p2.username, level: this.p2.level, trophies: this.p2.trophies, fortressMaxHp: this.p2.fortressMaxHp },
      opponent: { username: this.p1.username, level: this.p1.level, trophies: this.p1.trophies, fortressMaxHp: this.p1.fortressMaxHp },
      hand: this.p2.hand,
      nextCard: this.p2.drawQueue[0] || ''
    });

    this.tickHandle = setInterval(() => this.tick(TICK_MS / 1000), TICK_MS);
  }

  public hasPlayer(userId: string): boolean {
    return this.p1.userId === userId || this.p2.userId === userId;
  }

  public handleDisconnect(userId: string): void {
    if (this.ended) return;
    // Award win to remaining player on disconnect
    const winnerSide: 1 | 2 = this.p1.userId === userId ? 2 : 1;
    void this.finishMatch(winnerSide, 'opponent_disconnected');
  }

  public handlePlayCard(userId: string, cardId: string, lane: number, xPos: number): { ok: boolean; error?: string } {
    if (this.ended) return { ok: false, error: 'Match ended' };
    const player = this.p1.userId === userId ? this.p1 : this.p2.userId === userId ? this.p2 : null;
    if (!player) return { ok: false, error: 'Not in match' };
    if (lane !== 0 && lane !== 1 && lane !== 2) return { ok: false, error: 'Invalid lane' };

    const handIdx = player.hand.indexOf(cardId);
    if (handIdx === -1) return { ok: false, error: 'Card not in hand' };

    const card = getCard(cardId);
    if (!card) return { ok: false, error: 'Unknown card' };

    if (player.mana < card.mana_cost) return { ok: false, error: 'Not enough mana' };

    // Clamp spawn X to player's valid side for troops, or anywhere for spells
    let clampedX = Math.max(0.5, Math.min(FIELD_LENGTH - 0.5, xPos));
    if (card.card_type === 'troop') {
      clampedX = player.side === 1
        ? Math.max(1.2, Math.min(9.5, clampedX))
        : Math.max(10.5, Math.min(18.8, clampedX));
    }

    // Deduct mana & cycle hand
    player.mana = Math.max(0, player.mana - card.mana_cost);
    const nextCard = player.drawQueue.shift();
    if (nextCard) {
      player.hand[handIdx] = nextCard;
      player.drawQueue.push(cardId);
    }

    const level = player.cardLevels[cardId] || 1;

    if (card.card_type === 'spell') {
      this.castSpell(player, card, level, lane as 0 | 1 | 2, clampedX);
    } else {
      this.spawnTroops(player, card, level, lane as 0 | 1 | 2, clampedX);
    }

    // Notify player of updated hand immediately
    player.send('hand_update', {
      mana: Number(player.mana.toFixed(2)),
      hand: player.hand,
      nextCard: player.drawQueue[0] || ''
    });

    return { ok: true };
  }

  private spawnTroops(player: PlayerRuntime, card: CardDef, level: number, lane: 0 | 1 | 2, x: number): void {
    const hp = scaleStat(card.base_hp, level);
    const dmg = scaleStat(card.base_damage, level);
    const dir = player.side === 1 ? 1 : -1;

    for (let i = 0; i < card.spawn_count; i++) {
      const offset = (i - (card.spawn_count - 1) / 2) * 0.65 * dir;
      this.units.push({
        id: this.nextUnitId++,
        owner: player.side,
        cardId: card.id,
        name: card.name,
        element: card.element,
        lane,
        x: Math.max(1.0, Math.min(FIELD_LENGTH - 1.0, x + offset)),
        hp,
        maxHp: hp,
        damage: dmg,
        attackSpeed: Math.max(0.3, card.attack_speed),
        moveSpeed: card.move_speed,
        attackRange: card.attack_range,
        isFlying: card.is_flying,
        targetsAir: card.targets_air,
        splashRadius: card.splash_radius,
        abilityKey: card.ability_key,
        colorHex: card.color_hex,
        attackCooldown: 0.15,
        slowTimer: 0,
        isAttacking: false
      });
    }
  }

  private castSpell(player: PlayerRuntime, card: CardDef, level: number, lane: 0 | 1 | 2, x: number): void {
    const dmg = scaleStat(card.base_damage, level);
    const radius = Math.max(1.5, card.splash_radius);
    const enemySide: 1 | 2 = player.side === 1 ? 2 : 1;
    const pushDir = player.side === 1 ? 1 : -1;

    for (const u of this.units) {
      if (u.owner === enemySide && u.lane === lane && Math.abs(u.x - x) <= radius) {
        u.hp -= dmg;
        if (card.ability_key === 'freeze') {
          u.slowTimer = 3.5;
        } else if (card.ability_key === 'knockback') {
          u.x = Math.max(1.0, Math.min(FIELD_LENGTH - 1.0, u.x + pushDir * 3.0));
        }
      }
    }

    // Spell fortress damage if cast near enemy fortress
    const enemyFortressX = enemySide === 1 ? 0.0 : FIELD_LENGTH;
    if (Math.abs(x - enemyFortressX) <= radius) {
      const targetPlayer = enemySide === 1 ? this.p1 : this.p2;
      targetPlayer.fortressHp = Math.max(0, targetPlayer.fortressHp - Math.round(dmg * 0.6));
    }

    const vfxPayload = {
      cardId: card.id,
      owner: player.side,
      element: card.element,
      abilityKey: card.ability_key,
      lane,
      x,
      radius,
      colorHex: card.color_hex
    };
    this.p1.send('spell_fx', vfxPayload);
    this.p2.send('spell_fx', vfxPayload);
  }

  private tick(dt: number): void {
    if (this.ended) return;

    this.elapsedSec += dt;
    const manaSurge = this.elapsedSec >= MANA_SURGE_START_SEC;
    const manaRate = manaSurge ? 1.4 : 0.7;

    this.p1.mana = Math.min(10, this.p1.mana + manaRate * dt);
    this.p2.mana = Math.min(10, this.p2.mana + manaRate * dt);

    // Update units
    for (const u of this.units) {
      if (u.hp <= 0) continue;

      if (u.slowTimer > 0) u.slowTimer = Math.max(0, u.slowTimer - dt);
      const speedMult = u.slowTimer > 0 ? 0.5 : 1.0;

      if (u.attackCooldown > 0) u.attackCooldown = Math.max(0, u.attackCooldown - dt * speedMult);

      const dir = u.owner === 1 ? 1 : -1;
      const enemySide: 1 | 2 = u.owner === 1 ? 2 : 1;
      const enemyFortressX = enemySide === 1 ? 0.0 : FIELD_LENGTH;

      // Find nearest valid enemy unit in same lane in front/within range
      let target: ActiveUnit | null = null;
      let bestDist = Infinity;
      for (const other of this.units) {
        if (other.hp <= 0 || other.owner !== enemySide || other.lane !== u.lane) continue;
        if (other.isFlying && !u.targetsAir) continue;
        const dist = Math.abs(other.x - u.x);
        if (dist <= u.attackRange && dist < bestDist) {
          bestDist = dist;
          target = other;
        }
      }

      const distToFortress = Math.abs(enemyFortressX - u.x);

      if (target) {
        u.isAttacking = true;
        if (u.attackCooldown <= 0) {
          this.performAttack(u, target, enemySide);
          u.attackCooldown = u.attackSpeed;
        }
      } else if (distToFortress <= u.attackRange + 0.8) {
        u.isAttacking = true;
        if (u.attackCooldown <= 0) {
          const enemyPlayer = enemySide === 1 ? this.p1 : this.p2;
          enemyPlayer.fortressHp = Math.max(0, enemyPlayer.fortressHp - u.damage);
          u.attackCooldown = u.attackSpeed;
        }
      } else {
        u.isAttacking = false;
        u.x = Math.max(0.5, Math.min(FIELD_LENGTH - 0.5, u.x + dir * u.moveSpeed * speedMult * dt));
      }

      // Passive Heal Aura
      if (u.abilityKey === 'heal_aura' && u.attackCooldown <= 0) {
        for (const ally of this.units) {
          if (ally.hp > 0 && ally.owner === u.owner && ally.lane === u.lane && Math.abs(ally.x - u.x) <= 2.2) {
            ally.hp = Math.min(ally.maxHp, ally.hp + Math.round(u.damage * 0.45));
          }
        }
      }
    }

    // Remove dead units
    this.units = this.units.filter(u => u.hp > 0);

    // Check win conditions
    if (this.p1.fortressHp <= 0 || this.p2.fortressHp <= 0) {
      const winner: 1 | 2 | 0 = this.p1.fortressHp <= 0 && this.p2.fortressHp <= 0
        ? 0
        : this.p2.fortressHp <= 0 ? 1 : 2;
      void this.finishMatch(winner, 'fortress_destroyed');
      return;
    }

    if (this.elapsedSec >= MATCH_DURATION_SEC) {
      const winner: 1 | 2 | 0 =
        this.p1.fortressHp > this.p2.fortressHp ? 1 :
        this.p2.fortressHp > this.p1.fortressHp ? 2 : 0;
      void this.finishMatch(winner, 'time_up');
      return;
    }

    // Broadcast state at 10Hz (every 2 ticks = 100ms) for silky smooth mobile bandwidth
    this.snapshotCounter++;
    if (this.snapshotCounter % 2 === 0) {
      this.broadcastSnapshot(manaSurge);
    }
  }

  private performAttack(attacker: ActiveUnit, primaryTarget: ActiveUnit, enemySide: 1 | 2): void {
    const applyHit = (victim: ActiveUnit) => {
      victim.hp -= attacker.damage;
      if (attacker.abilityKey === 'frost_hit') {
        victim.slowTimer = 2.0;
      }
    };

    if (attacker.splashRadius > 0) {
      for (const other of this.units) {
        if (other.hp <= 0 || other.owner !== enemySide || other.lane !== attacker.lane) continue;
        if (Math.abs(other.x - primaryTarget.x) <= attacker.splashRadius) {
          applyHit(other);
        }
      }
    } else {
      applyHit(primaryTarget);
    }

    if (attacker.abilityKey === 'lifesteal') {
      attacker.hp = Math.min(attacker.maxHp, attacker.hp + Math.round(attacker.damage * 0.35));
    }
  }

  private broadcastSnapshot(manaSurge: boolean): void {
    const unitsPayload = this.units.map(u => ({
      id: u.id,
      owner: u.owner,
      cardId: u.cardId,
      element: u.element,
      lane: u.lane,
      x: Number(u.x.toFixed(2)),
      hp: Math.max(0, Math.round(u.hp)),
      maxHp: u.maxHp,
      isFlying: u.isFlying,
      isAttacking: u.isAttacking,
      slowed: u.slowTimer > 0,
      colorHex: u.colorHex
    }));

    const common = {
      timeLeft: Math.max(0, Math.ceil(MATCH_DURATION_SEC - this.elapsedSec)),
      manaSurge,
      p1Hp: Math.round(this.p1.fortressHp),
      p1MaxHp: this.p1.fortressMaxHp,
      p2Hp: Math.round(this.p2.fortressHp),
      p2MaxHp: this.p2.fortressMaxHp,
      units: unitsPayload
    };

    this.p1.send('battle_state', { ...common, yourMana: Number(this.p1.mana.toFixed(2)) });
    this.p2.send('battle_state', { ...common, yourMana: Number(this.p2.mana.toFixed(2)) });
  }

  private async finishMatch(winnerSide: 1 | 2 | 0, reason: string): Promise<void> {
    if (this.ended) return;
    this.ended = true;
    if (this.tickHandle) clearInterval(this.tickHandle);

    const winnerId = winnerSide === 1 ? this.p1.userId : winnerSide === 2 ? this.p2.userId : null;
    const p1Delta = this.mode === 'friendly' ? 0 : (winnerSide === 1 ? 30 : winnerSide === 2 ? -20 : 0);
    const p2Delta = this.mode === 'friendly' ? 0 : (winnerSide === 2 ? 30 : winnerSide === 1 ? -20 : 0);

    let p1ChestAwarded: string | null = null;
    let p2ChestAwarded: string | null = null;

    try {
      // Persist battle history
      await supabaseAdmin.from('battle_history').insert({
        player1_id: this.p1.userId,
        player2_id: this.p2.userId,
        winner_id: winnerId,
        player1_trophies_delta: p1Delta,
        player2_trophies_delta: p2Delta,
        realm_id: this.realmId,
        duration_sec: Math.round(this.elapsedSec),
        battle_mode: this.mode
      });

      if (this.mode === 'ranked') {
        p1ChestAwarded = await this.settlePlayer(this.p1.userId, winnerSide === 1, winnerSide === 2, p1Delta);
        p2ChestAwarded = await this.settlePlayer(this.p2.userId, winnerSide === 2, winnerSide === 1, p2Delta);
      }
    } catch (err) {
      console.error('[BattleMatch] Failed to settle match in Supabase:', err);
    }

    this.p1.send('battle_end', {
      winnerSide,
      youWon: winnerSide === 1,
      draw: winnerSide === 0,
      reason,
      trophiesDelta: p1Delta,
      goldEarned: winnerSide === 1 ? 45 : 10,
      chestAwarded: p1ChestAwarded
    });

    this.p2.send('battle_end', {
      winnerSide,
      youWon: winnerSide === 2,
      draw: winnerSide === 0,
      reason,
      trophiesDelta: p2Delta,
      goldEarned: winnerSide === 2 ? 45 : 10,
      chestAwarded: p2ChestAwarded
    });

    this.onFinishCallback(this.matchId);
  }

  private async settlePlayer(userId: string, won: boolean, lost: boolean, trophiesDelta: number): Promise<string | null> {
    const { data: prof } = await supabaseAdmin.from('profiles').select('*').eq('id', userId).single();
    if (!prof) return null;

    const newTrophies = Math.max(0, prof.trophies + trophiesDelta);
    const highestTrophies = Math.max(prof.highest_trophies, newTrophies);
    const goldEarned = won ? 45 : 10;
    const victoryProgress = won ? Math.min(8, prof.victory_chest_progress + 1) : prof.victory_chest_progress;

    await supabaseAdmin.from('profiles').update({
      trophies: newTrophies,
      highest_trophies: highestTrophies,
      gold: prof.gold + goldEarned,
      wins: prof.wins + (won ? 1 : 0),
      losses: prof.losses + (lost ? 1 : 0),
      victory_chest_progress: victoryProgress,
      updated_at: new Date().toISOString()
    }).eq('id', userId);

    // Award chest on win if an empty slot exists
    if (won) {
      const { data: slots } = await supabaseAdmin
        .from('chest_slots')
        .select('*')
        .eq('user_id', userId)
        .eq('state', 'empty')
        .order('slot_index', { ascending: true })
        .limit(1);

      if (slots && slots.length > 0) {
        const roll = Math.random();
        const chestType = roll < 0.65 ? 'silver' : roll < 0.92 ? 'gold' : 'magical';
        const realm = getRealmForTrophies(newTrophies);
        await supabaseAdmin.from('chest_slots').update({
          chest_type: chestType,
          realm_id: realm.id,
          state: 'locked',
          unlock_duration_sec: getChestUnlockSeconds(chestType),
          unlock_started_at: null,
          unlock_ends_at: null
        }).eq('user_id', userId).eq('slot_index', slots[0].slot_index);
        return chestType;
      }
    }
    return null;
  }
}
