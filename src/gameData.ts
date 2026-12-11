import { supabaseAdmin } from './supabase';

export interface RealmDef {
  id: number;
  name: string;
  element: string;
  min_trophies: number;
  fortress_hp: number;
  theme_hex: string;
  description: string;
}

export interface CardDef {
  id: string;
  name: string;
  card_type: 'troop' | 'spell';
  rarity: 'common' | 'rare' | 'epic' | 'legendary';
  element: 'fire' | 'frost' | 'shadow' | 'nature' | 'storm';
  mana_cost: number;
  unlock_realm_id: number;
  base_hp: number;
  base_damage: number;
  attack_speed: number;
  move_speed: number;
  attack_range: number;
  spawn_count: number;
  is_flying: boolean;
  targets_air: boolean;
  splash_radius: number;
  ability_key: string;
  color_hex: string;
  description: string;
}

let cachedRealms: RealmDef[] = [];
let cachedCards: Map<string, CardDef> = new Map();

export async function loadMasterGameData(): Promise<void> {
  const [realmsRes, cardsRes] = await Promise.all([
    supabaseAdmin.from('realms').select('*').order('id', { ascending: true }),
    supabaseAdmin.from('cards').select('*').order('unlock_realm_id', { ascending: true })
  ]);

  if (realmsRes.error) throw new Error(`Failed to load realms: ${realmsRes.error.message}`);
  if (cardsRes.error) throw new Error(`Failed to load cards: ${cardsRes.error.message}`);

  cachedRealms = (realmsRes.data || []) as RealmDef[];
  cachedCards = new Map();
  for (const c of (cardsRes.data || []) as CardDef[]) {
    cachedCards.set(c.id, {
      ...c,
      attack_speed: Number(c.attack_speed),
      move_speed: Number(c.move_speed),
      attack_range: Number(c.attack_range),
      splash_radius: Number(c.splash_radius)
    });
  }
  console.log(`[GameData] Loaded ${cachedRealms.length} realms and ${cachedCards.size} cards from Supabase.`);
}

export function getRealms(): RealmDef[] {
  return cachedRealms;
}

export function getCardsList(): CardDef[] {
  return Array.from(cachedCards.values());
}

export function getCard(cardId: string): CardDef | undefined {
  return cachedCards.get(cardId);
}

export function getRealmForTrophies(trophies: number): RealmDef {
  let best = cachedRealms[0];
  for (const r of cachedRealms) {
    if (trophies >= r.min_trophies) best = r;
  }
  return best;
}

export function scaleStat(base: number, level: number): number {
  return Math.round(base * Math.pow(1.1, Math.max(0, level - 1)));
}

export function getUpgradeRequirement(rarity: CardDef['rarity'], currentLevel: number): { cardsNeeded: number; goldCost: number; xpReward: number } {
  const baseCards: Record<CardDef['rarity'], number> = {
    common: 2,
    rare: 2,
    epic: 2,
    legendary: 1
  };
  const baseGold: Record<CardDef['rarity'], number> = {
    common: 20,
    rare: 50,
    epic: 150,
    legendary: 400
  };
  const mult = Math.pow(2, Math.max(0, currentLevel - 1));
  return {
    cardsNeeded: Math.min(200, baseCards[rarity] * mult),
    goldCost: Math.min(50000, baseGold[rarity] * mult),
    xpReward: 15 * currentLevel
  };
}

export function getXpForNextLevel(level: number): number {
  return 100 * level;
}

export interface ChestRewardResult {
  gold: number;
  gems: number;
  cards: Array<{ card_id: string; count: number }>;
}

export function rollChestRewards(chestType: string, realmId: number): ChestRewardResult {
  const eligible = getCardsList().filter(c => c.unlock_realm_id <= Math.max(1, realmId));
  const pool = eligible.length > 0 ? eligible : getCardsList();

  const configs: Record<string, { goldMin: number; goldMax: number; gemsMin: number; gemsMax: number; cardDrops: number; totalCards: number }> = {
    wood:    { goldMin: 40,  goldMax: 80,   gemsMin: 0, gemsMax: 2,  cardDrops: 2, totalCards: 5 },
    free:    { goldMin: 50,  goldMax: 100,  gemsMin: 1, gemsMax: 3,  cardDrops: 2, totalCards: 6 },
    silver:  { goldMin: 90,  goldMax: 160,  gemsMin: 0, gemsMax: 3,  cardDrops: 3, totalCards: 10 },
    victory: { goldMin: 140, goldMax: 240,  gemsMin: 2, gemsMax: 5,  cardDrops: 3, totalCards: 14 },
    gold:    { goldMin: 220, goldMax: 380,  gemsMin: 2, gemsMax: 6,  cardDrops: 4, totalCards: 22 },
    great:   { goldMin: 450, goldMax: 700,  gemsMin: 5, gemsMax: 12, cardDrops: 5, totalCards: 38 },
    magical: { goldMin: 800, goldMax: 1200, gemsMin: 8, gemsMax: 20, cardDrops: 6, totalCards: 60 }
  };

  const cfg = configs[chestType] || configs.wood;
  const randInt = (min: number, max: number) => Math.floor(Math.random() * (max - min + 1)) + min;

  const gold = randInt(cfg.goldMin, cfg.goldMax) + realmId * 15;
  const gems = randInt(cfg.gemsMin, cfg.gemsMax);

  const picked = new Map<string, number>();
  let remaining = cfg.totalCards;
  for (let i = 0; i < cfg.cardDrops && remaining > 0; i++) {
    const card = pool[Math.floor(Math.random() * pool.length)];
    const amount = i === cfg.cardDrops - 1 ? remaining : Math.max(1, Math.floor(remaining / (cfg.cardDrops - i)));
    picked.set(card.id, (picked.get(card.id) || 0) + amount);
    remaining -= amount;
  }

  return {
    gold,
    gems,
    cards: Array.from(picked.entries()).map(([card_id, count]) => ({ card_id, count }))
  };
}

export function getChestUnlockSeconds(chestType: string): number {
  switch (chestType) {
    case 'wood': return 15;
    case 'silver': return 3 * 3600;
    case 'gold': return 6 * 3600;
    case 'great': return 8 * 3600;
    case 'magical': return 12 * 3600;
    default: return 3 * 3600;
  }
}
