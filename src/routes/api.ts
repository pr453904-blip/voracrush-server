import { Router, Response } from 'express';
import { AuthedRequest, requireAuth, supabaseAdmin, supabaseAnon } from '../supabase';
import {
  getCard,
  getCardsList,
  getRealmForTrophies,
  getRealms,
  getUpgradeRequirement,
  getXpForNextLevel,
  rollChestRewards
} from '../gameData';
import { RealtimeHub } from '../battle/RealtimeHub';

export function createApiRouter(hub: RealtimeHub): Router {
  const router = Router();

  // --------------------------------------------------------------------------
  // AUTH (Real Supabase Auth)
  // --------------------------------------------------------------------------
  router.post('/auth/register', async (req, res) => {
    try {
      const email = String(req.body.email || '').trim().toLowerCase();
      const password = String(req.body.password || '');
      const username = String(req.body.username || '').trim();

      if (!email || password.length < 6 || username.length < 3 || username.length > 20) {
        return res.status(400).json({ error: 'Provide valid email, password (6+ chars), and username (3-20 chars).' });
      }

      // Check username uniqueness
      const { data: existing } = await supabaseAdmin
        .from('profiles')
        .select('id')
        .ilike('username', username)
        .maybeSingle();

      if (existing) {
        return res.status(409).json({ error: 'Username already taken.' });
      }

      // Create real Supabase Auth user (auto-confirmed for instant mobile play)
      const { data: created, error: createErr } = await supabaseAdmin.auth.admin.createUser({
        email,
        password,
        email_confirm: true,
        user_metadata: { username }
      });

      if (createErr || !created.user) {
        return res.status(400).json({ error: createErr?.message || 'Registration failed' });
      }

      // Sign in to return real JWT session
      const { data: signIn, error: signErr } = await supabaseAnon.auth.signInWithPassword({ email, password });
      if (signErr || !signIn.session) {
        return res.status(500).json({ error: signErr?.message || 'Created user but login failed' });
      }

      return res.json({
        access_token: signIn.session.access_token,
        refresh_token: signIn.session.refresh_token,
        user_id: created.user.id,
        username
      });
    } catch (err: unknown) {
      return res.status(500).json({ error: err instanceof Error ? err.message : 'Server error' });
    }
  });

  router.post('/auth/login', async (req, res) => {
    try {
      const email = String(req.body.email || '').trim().toLowerCase();
      const password = String(req.body.password || '');
      if (!email || !password) {
        return res.status(400).json({ error: 'Email and password required.' });
      }

      const { data, error } = await supabaseAnon.auth.signInWithPassword({ email, password });
      if (error || !data.session || !data.user) {
        return res.status(401).json({ error: error?.message || 'Invalid credentials' });
      }

      return res.json({
        access_token: data.session.access_token,
        refresh_token: data.session.refresh_token,
        user_id: data.user.id
      });
    } catch (err: unknown) {
      return res.status(500).json({ error: err instanceof Error ? err.message : 'Server error' });
    }
  });

  // --------------------------------------------------------------------------
  // PLAYER STATE (/api/me) — 100% Real DB Data
  // --------------------------------------------------------------------------
  router.get('/me', requireAuth, async (req: AuthedRequest, res: Response) => {
    try {
      const userId = req.userId!;
      const [profRes, cardsRes, decksRes, chestsRes, offersRes] = await Promise.all([
        supabaseAdmin.from('profiles').select('*').eq('id', userId).single(),
        supabaseAdmin.from('user_cards').select('*').eq('user_id', userId),
        supabaseAdmin.from('user_decks').select('*').eq('user_id', userId).order('slot_index'),
        supabaseAdmin.from('chest_slots').select('*').eq('user_id', userId).order('slot_index'),
        supabaseAdmin.from('store_offers').select('*').eq('active', true).order('sort_order')
      ]);

      if (profRes.error || !profRes.data) {
        return res.status(404).json({ error: 'Profile not found' });
      }

      const profile = profRes.data;
      const currentRealm = getRealmForTrophies(profile.trophies);

      // Update any unlocking chest that has finished based on server UTC time
      const now = Date.now();
      const chestSlots = chestsRes.data || [];
      for (const slot of chestSlots) {
        if (slot.state === 'unlocking' && slot.unlock_ends_at && new Date(slot.unlock_ends_at).getTime() <= now) {
          slot.state = 'ready';
          await supabaseAdmin
            .from('chest_slots')
            .update({ state: 'ready' })
            .eq('user_id', userId)
            .eq('slot_index', slot.slot_index);
        }
      }

      // Ensure today's 3 Daily Deals exist for this user
      const todayStr = new Date().toISOString().slice(0, 10);
      let { data: deals } = await supabaseAdmin
        .from('daily_deals')
        .select('*')
        .eq('user_id', userId)
        .eq('deal_date', todayStr)
        .order('slot_index');

      if (!deals || deals.length === 0) {
        const unlocked = getCardsList().filter(c => c.unlock_realm_id <= currentRealm.id);
        const picks = unlocked.sort(() => Math.random() - 0.5).slice(0, 3);
        const tomorrow = new Date();
        tomorrow.setUTCHours(24, 0, 0, 0);

        const rows = picks.map((c, idx) => ({
          user_id: userId,
          deal_date: todayStr,
          slot_index: idx,
          card_id: c.id,
          price_gold: c.rarity === 'common' ? 20 : c.rarity === 'rare' ? 100 : c.rarity === 'epic' ? 800 : 2500,
          quantity: c.rarity === 'common' ? 5 : c.rarity === 'rare' ? 3 : 1,
          purchased: false,
          expires_at: tomorrow.toISOString()
        }));

        if (rows.length > 0) {
          const inserted = await supabaseAdmin.from('daily_deals').insert(rows).select();
          deals = inserted.data || [];
        }
      }

      let clan = null;
      if (profile.clan_id) {
        const { data: clanData } = await supabaseAdmin.from('clans').select('*').eq('id', profile.clan_id).single();
        clan = clanData;
      }

      return res.json({
        serverTimeUtc: new Date().toISOString(),
        profile: {
          ...profile,
          xp_needed: getXpForNextLevel(profile.level),
          current_realm_id: currentRealm.id,
          current_realm_name: currentRealm.name
        },
        realms: getRealms(),
        catalog: getCardsList(),
        userCards: cardsRes.data || [],
        decks: decksRes.data || [],
        chestSlots,
        dailyDeals: deals || [],
        storeOffers: offersRes.data || [],
        clan,
        serverStats: hub.getStats()
      });
    } catch (err: unknown) {
      return res.status(500).json({ error: err instanceof Error ? err.message : 'Server error' });
    }
  });

  // --------------------------------------------------------------------------
  // DECK BUILDER (14 Cards, Max 2 Duplicates)
  // --------------------------------------------------------------------------
  router.put('/deck', requireAuth, async (req: AuthedRequest, res: Response) => {
    try {
      const userId = req.userId!;
      const slotIndex = Number(req.body.slot_index || 1);
      const cardIds: string[] = Array.isArray(req.body.card_ids) ? req.body.card_ids.map(String) : [];

      if (slotIndex < 1 || slotIndex > 3 || cardIds.length !== 14) {
        return res.status(400).json({ error: 'Deck must have slot_index 1-3 and exactly 14 cards.' });
      }

      const { data: owned } = await supabaseAdmin.from('user_cards').select('card_id').eq('user_id', userId);
      const ownedSet = new Set((owned || []).map(r => r.card_id));

      const counts = new Map<string, number>();
      for (const cid of cardIds) {
        if (!ownedSet.has(cid)) return res.status(400).json({ error: `Card not owned: ${cid}` });
        const n = (counts.get(cid) || 0) + 1;
        if (n > 2) return res.status(400).json({ error: `Max 2 copies allowed per card: ${cid}` });
        counts.set(cid, n);
      }

      await supabaseAdmin.from('user_decks').upsert({
        user_id: userId,
        slot_index: slotIndex,
        card_ids: cardIds,
        updated_at: new Date().toISOString()
      });

      await supabaseAdmin.from('profiles').update({ active_deck_slot: slotIndex }).eq('id', userId);

      return res.json({ ok: true, slot_index: slotIndex, card_ids: cardIds });
    } catch (err: unknown) {
      return res.status(500).json({ error: err instanceof Error ? err.message : 'Server error' });
    }
  });

  // --------------------------------------------------------------------------
  // CARD UPGRADE (Server-Validated Gold & Card Count)
  // --------------------------------------------------------------------------
  router.post('/cards/upgrade', requireAuth, async (req: AuthedRequest, res: Response) => {
    try {
      const userId = req.userId!;
      const cardId = String(req.body.card_id || '');
      const cardDef = getCard(cardId);
      if (!cardDef) return res.status(404).json({ error: 'Card not found' });

      const [profRes, ucRes] = await Promise.all([
        supabaseAdmin.from('profiles').select('*').eq('id', userId).single(),
        supabaseAdmin.from('user_cards').select('*').eq('user_id', userId).eq('card_id', cardId).single()
      ]);

      if (!profRes.data || !ucRes.data) return res.status(404).json({ error: 'Owned card not found' });
      if (ucRes.data.level >= 13) return res.status(400).json({ error: 'Card already at max level' });

      const reqs = getUpgradeRequirement(cardDef.rarity, ucRes.data.level);
      if (ucRes.data.count < reqs.cardsNeeded) {
        return res.status(400).json({ error: `Need ${reqs.cardsNeeded} cards (have ${ucRes.data.count})` });
      }
      if (profRes.data.gold < reqs.goldCost) {
        return res.status(400).json({ error: `Need ${reqs.goldCost} gold` });
      }

      let newXp = profRes.data.xp + reqs.xpReward;
      let newLevel = profRes.data.level;
      while (newXp >= getXpForNextLevel(newLevel)) {
        newXp -= getXpForNextLevel(newLevel);
        newLevel++;
      }

      await Promise.all([
        supabaseAdmin.from('user_cards').update({
          level: ucRes.data.level + 1,
          count: ucRes.data.count - reqs.cardsNeeded,
          is_new: false,
          updated_at: new Date().toISOString()
        }).eq('user_id', userId).eq('card_id', cardId),
        supabaseAdmin.from('profiles').update({
          gold: profRes.data.gold - reqs.goldCost,
          xp: newXp,
          level: newLevel,
          updated_at: new Date().toISOString()
        }).eq('id', userId)
      ]);

      return res.json({
        ok: true,
        card_id: cardId,
        new_card_level: ucRes.data.level + 1,
        gold_remaining: profRes.data.gold - reqs.goldCost,
        player_level: newLevel,
        player_xp: newXp
      });
    } catch (err: unknown) {
      return res.status(500).json({ error: err instanceof Error ? err.message : 'Server error' });
    }
  });

  // --------------------------------------------------------------------------
  // CHESTS (4 Slots + Free Chest + Victory Chest)
  // --------------------------------------------------------------------------
  async function grantChestRewards(userId: string, chestType: string, realmId: number) {
    const rewards = rollChestRewards(chestType, realmId);
    const { data: prof } = await supabaseAdmin.from('profiles').select('gold, gems').eq('id', userId).single();
    if (prof) {
      await supabaseAdmin.from('profiles').update({
        gold: prof.gold + rewards.gold,
        gems: prof.gems + rewards.gems
      }).eq('id', userId);
    }

    for (const drop of rewards.cards) {
      const { data: existing } = await supabaseAdmin
        .from('user_cards')
        .select('count')
        .eq('user_id', userId)
        .eq('card_id', drop.card_id)
        .maybeSingle();

      if (existing) {
        await supabaseAdmin
          .from('user_cards')
          .update({ count: existing.count + drop.count, updated_at: new Date().toISOString() })
          .eq('user_id', userId)
          .eq('card_id', drop.card_id);
      } else {
        await supabaseAdmin.from('user_cards').insert({
          user_id: userId,
          card_id: drop.card_id,
          level: 1,
          count: drop.count,
          is_new: true
        });
      }
    }
    return rewards;
  }

  router.post('/chests/start', requireAuth, async (req: AuthedRequest, res: Response) => {
    try {
      const userId = req.userId!;
      const slotIndex = Number(req.body.slot_index);

      const { data: slots } = await supabaseAdmin.from('chest_slots').select('*').eq('user_id', userId);
      if (!slots) return res.status(404).json({ error: 'Slots not found' });

      if (slots.some(s => s.state === 'unlocking')) {
        return res.status(400).json({ error: 'Another chest is already unlocking.' });
      }
      const target = slots.find(s => s.slot_index === slotIndex);
      if (!target || target.state !== 'locked') {
        return res.status(400).json({ error: 'Chest slot is not locked.' });
      }

      const now = new Date();
      const endsAt = new Date(now.getTime() + (target.unlock_duration_sec || 15) * 1000);

      await supabaseAdmin.from('chest_slots').update({
        state: 'unlocking',
        unlock_started_at: now.toISOString(),
        unlock_ends_at: endsAt.toISOString()
      }).eq('user_id', userId).eq('slot_index', slotIndex);

      return res.json({ ok: true, slot_index: slotIndex, unlock_ends_at: endsAt.toISOString() });
    } catch (err: unknown) {
      return res.status(500).json({ error: err instanceof Error ? err.message : 'Server error' });
    }
  });

  router.post('/chests/open', requireAuth, async (req: AuthedRequest, res: Response) => {
    try {
      const userId = req.userId!;
      const slotIndex = Number(req.body.slot_index);
      const instantWithGems = Boolean(req.body.instant_with_gems);

      const { data: slot } = await supabaseAdmin
        .from('chest_slots')
        .select('*')
        .eq('user_id', userId)
        .eq('slot_index', slotIndex)
        .single();

      if (!slot || slot.state === 'empty' || !slot.chest_type) {
        return res.status(400).json({ error: 'No chest in this slot.' });
      }

      const nowMs = Date.now();
      const endsMs = slot.unlock_ends_at ? new Date(slot.unlock_ends_at).getTime() : nowMs + slot.unlock_duration_sec * 1000;
      const remainingSec = slot.state === 'ready' ? 0 : Math.max(0, Math.ceil((endsMs - nowMs) / 1000));

      if (remainingSec > 0) {
        if (!instantWithGems) {
          return res.status(400).json({ error: `Chest not ready (${remainingSec}s remaining)` });
        }
        const gemCost = Math.max(1, Math.ceil(remainingSec / 600)); // 1 gem per 10 minutes
        const { data: prof } = await supabaseAdmin.from('profiles').select('gems').eq('id', userId).single();
        if (!prof || prof.gems < gemCost) {
          return res.status(400).json({ error: `Need ${gemCost} gems to open now` });
        }
        await supabaseAdmin.from('profiles').update({ gems: prof.gems - gemCost }).eq('id', userId);
      }

      const rewards = await grantChestRewards(userId, slot.chest_type, slot.realm_id || 1);

      await supabaseAdmin.from('chest_slots').update({
        chest_type: null,
        realm_id: null,
        state: 'empty',
        unlock_duration_sec: 0,
        unlock_started_at: null,
        unlock_ends_at: null
      }).eq('user_id', userId).eq('slot_index', slotIndex);

      return res.json({ ok: true, rewards });
    } catch (err: unknown) {
      return res.status(500).json({ error: err instanceof Error ? err.message : 'Server error' });
    }
  });

  router.post('/chests/free', requireAuth, async (req: AuthedRequest, res: Response) => {
    try {
      const userId = req.userId!;
      const { data: prof } = await supabaseAdmin.from('profiles').select('*').eq('id', userId).single();
      if (!prof) return res.status(404).json({ error: 'Profile not found' });

      if (new Date(prof.free_chest_next_at).getTime() > Date.now()) {
        return res.status(400).json({ error: 'Free chest is still cooling down.' });
      }

      const realm = getRealmForTrophies(prof.trophies);
      const nextAt = new Date(Date.now() + 4 * 3600 * 1000).toISOString();
      await supabaseAdmin.from('profiles').update({ free_chest_next_at: nextAt }).eq('id', userId);

      const rewards = await grantChestRewards(userId, 'free', realm.id);
      return res.json({ ok: true, next_at: nextAt, rewards });
    } catch (err: unknown) {
      return res.status(500).json({ error: err instanceof Error ? err.message : 'Server error' });
    }
  });

  router.post('/chests/victory', requireAuth, async (req: AuthedRequest, res: Response) => {
    try {
      const userId = req.userId!;
      const { data: prof } = await supabaseAdmin.from('profiles').select('*').eq('id', userId).single();
      if (!prof) return res.status(404).json({ error: 'Profile not found' });

      if (prof.victory_chest_progress < 8) {
        return res.status(400).json({ error: `Need 8 wins (currently ${prof.victory_chest_progress}/8)` });
      }

      const realm = getRealmForTrophies(prof.trophies);
      await supabaseAdmin.from('profiles').update({ victory_chest_progress: 0 }).eq('id', userId);

      const rewards = await grantChestRewards(userId, 'victory', realm.id);
      return res.json({ ok: true, rewards });
    } catch (err: unknown) {
      return res.status(500).json({ error: err instanceof Error ? err.message : 'Server error' });
    }
  });

  // --------------------------------------------------------------------------
  // STORE (Daily Deals + Chest/Gold Offers)
  // --------------------------------------------------------------------------
  router.post('/store/buy-deal', requireAuth, async (req: AuthedRequest, res: Response) => {
    try {
      const userId = req.userId!;
      const slotIndex = Number(req.body.slot_index);
      const todayStr = new Date().toISOString().slice(0, 10);

      const { data: deal } = await supabaseAdmin
        .from('daily_deals')
        .select('*')
        .eq('user_id', userId)
        .eq('deal_date', todayStr)
        .eq('slot_index', slotIndex)
        .single();

      if (!deal || deal.purchased) return res.status(400).json({ error: 'Deal unavailable or already purchased.' });

      const { data: prof } = await supabaseAdmin.from('profiles').select('gold').eq('id', userId).single();
      if (!prof || prof.gold < deal.price_gold) return res.status(400).json({ error: 'Not enough gold.' });

      await supabaseAdmin.from('profiles').update({ gold: prof.gold - deal.price_gold }).eq('id', userId);
      await supabaseAdmin.from('daily_deals').update({ purchased: true }).eq('user_id', userId).eq('deal_date', todayStr).eq('slot_index', slotIndex);

      const { data: uc } = await supabaseAdmin.from('user_cards').select('count').eq('user_id', userId).eq('card_id', deal.card_id).maybeSingle();
      if (uc) {
        await supabaseAdmin.from('user_cards').update({ count: uc.count + deal.quantity }).eq('user_id', userId).eq('card_id', deal.card_id);
      } else {
        await supabaseAdmin.from('user_cards').insert({ user_id: userId, card_id: deal.card_id, level: 1, count: deal.quantity, is_new: true });
      }

      return res.json({ ok: true, card_id: deal.card_id, quantity: deal.quantity });
    } catch (err: unknown) {
      return res.status(500).json({ error: err instanceof Error ? err.message : 'Server error' });
    }
  });

  router.post('/store/buy-offer', requireAuth, async (req: AuthedRequest, res: Response) => {
    try {
      const userId = req.userId!;
      const offerId = String(req.body.offer_id || '');
      const { data: offer } = await supabaseAdmin.from('store_offers').select('*').eq('id', offerId).eq('active', true).single();
      if (!offer) return res.status(404).json({ error: 'Offer not found' });

      if (offer.currency === 'inr') {
        return res.status(402).json({ error: 'Real-money INR IAP requires verified Google Play Billing receipt.' });
      }

      const { data: prof } = await supabaseAdmin.from('profiles').select('*').eq('id', userId).single();
      if (!prof) return res.status(404).json({ error: 'Profile not found' });

      const cost = Number(offer.price_amount);
      if (offer.currency === 'gems') {
        if (prof.gems < cost) return res.status(400).json({ error: 'Not enough gems' });
        await supabaseAdmin.from('profiles').update({ gems: prof.gems - cost }).eq('id', userId);
      } else if (offer.currency === 'gold') {
        if (prof.gold < cost) return res.status(400).json({ error: 'Not enough gold' });
        await supabaseAdmin.from('profiles').update({ gold: prof.gold - cost }).eq('id', userId);
      }

      const rewardsObj = (offer.rewards || {}) as Record<string, unknown>;
      if (typeof rewardsObj.gold === 'number') {
        await supabaseAdmin.from('profiles').update({ gold: prof.gold + rewardsObj.gold }).eq('id', userId);
        return res.json({ ok: true, gold_added: rewardsObj.gold });
      }
      if (typeof rewardsObj.chest_type === 'string') {
        const realm = getRealmForTrophies(prof.trophies);
        const chestRewards = await grantChestRewards(userId, rewardsObj.chest_type, realm.id);
        return res.json({ ok: true, rewards: chestRewards });
      }

      return res.json({ ok: true });
    } catch (err: unknown) {
      return res.status(500).json({ error: err instanceof Error ? err.message : 'Server error' });
    }
  });

  // --------------------------------------------------------------------------
  // LEADERBOARD
  // --------------------------------------------------------------------------
  router.get('/leaderboard', async (_req, res) => {
    const { data, error } = await supabaseAdmin
      .from('profiles')
      .select('id, username, level, trophies, wins, clan_id')
      .order('trophies', { ascending: false })
      .limit(50);

    if (error) return res.status(500).json({ error: error.message });
    return res.json({ leaderboard: data || [] });
  });

  // --------------------------------------------------------------------------
  // CLANS (Create, Join, Leave, Messages, Card Request & Donate)
  // --------------------------------------------------------------------------
  router.get('/clans', async (_req, res) => {
    const { data, error } = await supabaseAdmin
      .from('clans')
      .select('*, clan_members(count)')
      .order('created_at', { ascending: false })
      .limit(30);
    if (error) return res.status(500).json({ error: error.message });
    return res.json({ clans: data || [] });
  });

  router.post('/clans/create', requireAuth, async (req: AuthedRequest, res: Response) => {
    try {
      const userId = req.userId!;
      const name = String(req.body.name || '').trim();
      const description = String(req.body.description || '').trim().slice(0, 140);
      if (name.length < 3 || name.length > 24) {
        return res.status(400).json({ error: 'Clan name must be 3-24 characters.' });
      }

      const { data: prof } = await supabaseAdmin.from('profiles').select('username, clan_id').eq('id', userId).single();
      if (!prof) return res.status(404).json({ error: 'Profile not found' });
      if (prof.clan_id) return res.status(400).json({ error: 'Leave your current clan first.' });

      const tag = name.replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 4) + Math.floor(10 + Math.random() * 89);
      const { data: clan, error } = await supabaseAdmin.from('clans').insert({
        name,
        tag,
        description,
        created_by: userId
      }).select().single();

      if (error || !clan) return res.status(400).json({ error: error?.message || 'Could not create clan' });

      await Promise.all([
        supabaseAdmin.from('clan_members').insert({ clan_id: clan.id, user_id: userId, role: 'leader' }),
        supabaseAdmin.from('profiles').update({ clan_id: clan.id }).eq('id', userId),
        supabaseAdmin.from('clan_messages').insert({
          clan_id: clan.id,
          user_id: userId,
          username: prof.username,
          msg_type: 'join',
          content: `${prof.username} founded the clan!`
        })
      ]);

      return res.json({ ok: true, clan });
    } catch (err: unknown) {
      return res.status(500).json({ error: err instanceof Error ? err.message : 'Server error' });
    }
  });

  router.post('/clans/join', requireAuth, async (req: AuthedRequest, res: Response) => {
    try {
      const userId = req.userId!;
      const clanId = String(req.body.clan_id || '');
      const { data: prof } = await supabaseAdmin.from('profiles').select('username, trophies, clan_id').eq('id', userId).single();
      if (!prof) return res.status(404).json({ error: 'Profile not found' });
      if (prof.clan_id) return res.status(400).json({ error: 'Already in a clan.' });

      const { data: clan } = await supabaseAdmin.from('clans').select('*').eq('id', clanId).single();
      if (!clan) return res.status(404).json({ error: 'Clan not found' });
      if (prof.trophies < clan.min_trophies) return res.status(400).json({ error: 'Not enough trophies for this clan.' });

      await supabaseAdmin.from('clan_members').insert({ clan_id: clan.id, user_id: userId, role: 'member' });
      await supabaseAdmin.from('profiles').update({ clan_id: clan.id }).eq('id', userId);
      const { data: msg } = await supabaseAdmin.from('clan_messages').insert({
        clan_id: clan.id,
        user_id: userId,
        username: prof.username,
        msg_type: 'join',
        content: 'has joined the clan'
      }).select().single();

      if (msg) hub.broadcastToClan(clan.id, 'clan_message', msg);
      return res.json({ ok: true, clan });
    } catch (err: unknown) {
      return res.status(500).json({ error: err instanceof Error ? err.message : 'Server error' });
    }
  });

  router.post('/clans/leave', requireAuth, async (req: AuthedRequest, res: Response) => {
    try {
      const userId = req.userId!;
      const { data: prof } = await supabaseAdmin.from('profiles').select('username, clan_id').eq('id', userId).single();
      if (!prof?.clan_id) return res.status(400).json({ error: 'Not in a clan.' });

      const oldClanId = prof.clan_id;
      await supabaseAdmin.from('clan_members').delete().eq('clan_id', oldClanId).eq('user_id', userId);
      await supabaseAdmin.from('profiles').update({ clan_id: null }).eq('id', userId);
      const { data: msg } = await supabaseAdmin.from('clan_messages').insert({
        clan_id: oldClanId,
        user_id: userId,
        username: prof.username,
        msg_type: 'leave',
        content: 'has left the clan'
      }).select().single();

      if (msg) hub.broadcastToClan(oldClanId, 'clan_message', msg);
      return res.json({ ok: true });
    } catch (err: unknown) {
      return res.status(500).json({ error: err instanceof Error ? err.message : 'Server error' });
    }
  });

  router.get('/clans/:clanId/messages', requireAuth, async (req: AuthedRequest, res: Response) => {
    const clanId = req.params.clanId;
    const { data, error } = await supabaseAdmin
      .from('clan_messages')
      .select('*')
      .eq('clan_id', clanId)
      .order('created_at', { ascending: false })
      .limit(50);

    if (error) return res.status(500).json({ error: error.message });
    return res.json({ messages: (data || []).reverse() });
  });

  router.post('/clans/request-card', requireAuth, async (req: AuthedRequest, res: Response) => {
    try {
      const userId = req.userId!;
      const cardId = String(req.body.card_id || '');
      const card = getCard(cardId);
      if (!card || (card.rarity !== 'common' && card.rarity !== 'rare')) {
        return res.status(400).json({ error: 'Only Common or Rare cards can be requested.' });
      }
      const { data: prof } = await supabaseAdmin.from('profiles').select('username, clan_id').eq('id', userId).single();
      if (!prof?.clan_id) return res.status(400).json({ error: 'Join a clan first.' });

      const maxCount = card.rarity === 'common' ? 10 : 2;
      const { data: msg } = await supabaseAdmin.from('clan_messages').insert({
        clan_id: prof.clan_id,
        user_id: userId,
        username: prof.username,
        msg_type: 'card_request',
        content: `Requested ${card.name}`,
        payload: { card_id: cardId, card_name: card.name, donated: 0, max: maxCount }
      }).select().single();

      if (msg) hub.broadcastToClan(prof.clan_id, 'clan_message', msg);
      return res.json({ ok: true, message: msg });
    } catch (err: unknown) {
      return res.status(500).json({ error: err instanceof Error ? err.message : 'Server error' });
    }
  });

  return router;
}
