import { Server as HttpServer } from 'http';
import { WebSocketServer, WebSocket } from 'ws';
import crypto from 'crypto';
import { supabaseAdmin, verifyJwtToken } from '../supabase';
import { BattleMatch, BattlePlayerInit } from './BattleEngine';

interface ConnectedClient {
  ws: WebSocket;
  userId: string;
  username: string;
  level: number;
  trophies: number;
  clanId: string | null;
  matchId: string | null;
}

interface FriendlyRoom {
  code: string;
  hostUserId: string;
  createdAt: number;
}

export class RealtimeHub {
  private wss: WebSocketServer;
  private clients: Map<string, ConnectedClient> = new Map();
  private matchmakingQueue: string[] = []; // userIds waiting for ranked 1v1
  private activeMatches: Map<string, BattleMatch> = new Map();
  private friendlyRooms: Map<string, FriendlyRoom> = new Map();

  constructor(server: HttpServer) {
    this.wss = new WebSocketServer({ server, path: '/ws' });
    this.wss.on('connection', (ws) => this.onConnection(ws));
    console.log('[RealtimeHub] WebSocket server mounted at /ws');
  }

  public getStats() {
    return {
      onlinePlayers: this.clients.size,
      queueSize: this.matchmakingQueue.length,
      activeMatches: this.activeMatches.size
    };
  }

  private send(ws: WebSocket, event: string, payload: unknown): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ event, payload }));
    }
  }

  private onConnection(ws: WebSocket): void {
    let authedUserId: string | null = null;

    ws.on('message', async (raw) => {
      let msg: { event?: string; payload?: Record<string, unknown> };
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }

      const event = msg.event || '';
      const payload = msg.payload || {};

      // 1. Authenticate first
      if (event === 'auth') {
        const token = String(payload.token || '');
        const verified = await verifyJwtToken(token);
        if (!verified) {
          this.send(ws, 'auth_error', { error: 'Invalid token' });
          ws.close();
          return;
        }

        const { data: profile } = await supabaseAdmin
          .from('profiles')
          .select('id, username, level, trophies, clan_id')
          .eq('id', verified.userId)
          .single();

        if (!profile) {
          this.send(ws, 'auth_error', { error: 'Profile not found' });
          ws.close();
          return;
        }

        // Kick old socket if same user reconnects
        const prev = this.clients.get(profile.id);
        if (prev && prev.ws !== ws) {
          try { prev.ws.close(); } catch { /* ignore */ }
        }

        authedUserId = profile.id;
        this.clients.set(profile.id, {
          ws,
          userId: profile.id,
          username: profile.username,
          level: profile.level,
          trophies: profile.trophies,
          clanId: profile.clan_id,
          matchId: null
        });

        this.send(ws, 'auth_ok', {
          userId: profile.id,
          username: profile.username,
          onlinePlayers: this.clients.size
        });
        return;
      }

      if (!authedUserId) {
        this.send(ws, 'error', { error: 'Authenticate first' });
        return;
      }

      const client = this.clients.get(authedUserId);
      if (!client) return;

      // 2. Ranked Matchmaking
      if (event === 'queue_join') {
        await this.handleQueueJoin(client);
      } else if (event === 'queue_leave') {
        this.removeFromQueue(client.userId);
        this.send(client.ws, 'queue_left', {});
      }

      // 3. Friendly 1v1 Battles
      else if (event === 'friendly_create') {
        const code = crypto.randomBytes(3).toString('hex').toUpperCase();
        this.friendlyRooms.set(code, { code, hostUserId: client.userId, createdAt: Date.now() });
        this.send(client.ws, 'friendly_created', { code });

        // Broadcast friendly challenge in clan if in a clan
        if (client.clanId) {
          const { data: savedMsg } = await supabaseAdmin.from('clan_messages').insert({
            clan_id: client.clanId,
            user_id: client.userId,
            username: client.username,
            msg_type: 'friendly_battle',
            content: `${client.username} started a Friendly Battle! Code: ${code}`,
            payload: { code }
          }).select().single();
          if (savedMsg) this.broadcastToClan(client.clanId, 'clan_message', savedMsg);
        }
      } else if (event === 'friendly_join') {
        const code = String(payload.code || '').toUpperCase().trim();
        const room = this.friendlyRooms.get(code);
        if (!room) {
          this.send(client.ws, 'error', { error: 'Friendly battle room not found' });
          return;
        }
        const host = this.clients.get(room.hostUserId);
        if (!host || host.userId === client.userId || host.matchId) {
          this.send(client.ws, 'error', { error: 'Host is unavailable' });
          return;
        }
        this.friendlyRooms.delete(code);
        await this.startMatch('friendly', host, client);
      }

      // 4. In-Match Actions
      else if (event === 'play_card') {
        if (!client.matchId) return;
        const match = this.activeMatches.get(client.matchId);
        if (!match) return;
        const res = match.handlePlayCard(
          client.userId,
          String(payload.cardId || ''),
          Number(payload.lane ?? 1),
          Number(payload.x ?? 5)
        );
        if (!res.ok) {
          this.send(client.ws, 'play_card_rejected', { error: res.error });
        }
      }

      // 5. Real-Time Clan Chat
      else if (event === 'clan_chat') {
        const text = String(payload.content || '').trim().slice(0, 300);
        if (!text) return;
        // Refresh clan_id from DB in case player just joined
        const { data: prof } = await supabaseAdmin.from('profiles').select('clan_id, username').eq('id', client.userId).single();
        if (!prof?.clan_id) {
          this.send(client.ws, 'error', { error: 'You are not in a clan' });
          return;
        }
        client.clanId = prof.clan_id;
        const { data: saved } = await supabaseAdmin.from('clan_messages').insert({
          clan_id: prof.clan_id,
          user_id: client.userId,
          username: prof.username,
          msg_type: 'chat',
          content: text,
          payload: {}
        }).select().single();

        if (saved) {
          this.broadcastToClan(prof.clan_id, 'clan_message', saved);
        }
      }
    });

    ws.on('close', () => {
      if (!authedUserId) return;
      const client = this.clients.get(authedUserId);
      if (client && client.ws === ws) {
        this.removeFromQueue(authedUserId);
        if (client.matchId) {
          const match = this.activeMatches.get(client.matchId);
          if (match) match.handleDisconnect(authedUserId);
        }
        this.clients.delete(authedUserId);
      }
    });
  }

  public broadcastToClan(clanId: string, event: string, payload: unknown): void {
    for (const c of this.clients.values()) {
      if (c.clanId === clanId) {
        this.send(c.ws, event, payload);
      }
    }
  }

  private removeFromQueue(userId: string): void {
    this.matchmakingQueue = this.matchmakingQueue.filter(id => id !== userId);
  }

  private async handleQueueJoin(client: ConnectedClient): Promise<void> {
    if (client.matchId) return;
    if (!this.matchmakingQueue.includes(client.userId)) {
      this.matchmakingQueue.push(client.userId);
    }

    // Refresh trophies
    const { data: prof } = await supabaseAdmin.from('profiles').select('trophies, level').eq('id', client.userId).single();
    if (prof) {
      client.trophies = prof.trophies;
      client.level = prof.level;
    }

    this.send(client.ws, 'queue_status', {
      waiting: true,
      queueSize: this.matchmakingQueue.length
    });

    // Try to pair two closest-trophy online players immediately
    if (this.matchmakingQueue.length >= 2) {
      const p1Id = this.matchmakingQueue.shift()!;
      let bestIdx = 0;
      let bestDiff = Infinity;
      const c1 = this.clients.get(p1Id);
      if (!c1) return;

      for (let i = 0; i < this.matchmakingQueue.length; i++) {
        const cand = this.clients.get(this.matchmakingQueue[i]);
        if (!cand) continue;
        const diff = Math.abs(cand.trophies - c1.trophies);
        if (diff < bestDiff) {
          bestDiff = diff;
          bestIdx = i;
        }
      }

      const p2Id = this.matchmakingQueue.splice(bestIdx, 1)[0];
      const c2 = this.clients.get(p2Id);
      if (!c2) {
        this.matchmakingQueue.unshift(p1Id);
        return;
      }

      await this.startMatch('ranked', c1, c2);
    }
  }

  private async loadBattleInit(client: ConnectedClient): Promise<BattlePlayerInit | null> {
    const [profRes, cardsRes] = await Promise.all([
      supabaseAdmin.from('profiles').select('username, level, trophies, active_deck_slot').eq('id', client.userId).single(),
      supabaseAdmin.from('user_cards').select('card_id, level').eq('user_id', client.userId)
    ]);

    if (!profRes.data) return null;
    const { data: deckRow } = await supabaseAdmin
      .from('user_decks')
      .select('card_ids')
      .eq('user_id', client.userId)
      .eq('slot_index', profRes.data.active_deck_slot || 1)
      .single();

    if (!deckRow || !Array.isArray(deckRow.card_ids) || deckRow.card_ids.length !== 14) {
      return null;
    }

    const cardLevels: Record<string, number> = {};
    for (const row of cardsRes.data || []) {
      cardLevels[row.card_id] = row.level;
    }

    return {
      userId: client.userId,
      username: profRes.data.username,
      level: profRes.data.level,
      trophies: profRes.data.trophies,
      deckCardIds: deckRow.card_ids,
      cardLevels,
      send: (event, payload) => this.send(client.ws, event, payload)
    };
  }

  private async startMatch(mode: 'ranked' | 'friendly', c1: ConnectedClient, c2: ConnectedClient): Promise<void> {
    const [init1, init2] = await Promise.all([this.loadBattleInit(c1), this.loadBattleInit(c2)]);
    if (!init1 || !init2) {
      this.send(c1.ws, 'error', { error: 'Could not load player decks for battle' });
      this.send(c2.ws, 'error', { error: 'Could not load player decks for battle' });
      return;
    }

    const matchId = crypto.randomUUID();
    c1.matchId = matchId;
    c2.matchId = matchId;

    const match = new BattleMatch(matchId, mode, init1, init2, (finishedId) => {
      this.activeMatches.delete(finishedId);
      if (c1.matchId === finishedId) c1.matchId = null;
      if (c2.matchId === finishedId) c2.matchId = null;
    });

    this.activeMatches.set(matchId, match);
    match.start();
  }
}
