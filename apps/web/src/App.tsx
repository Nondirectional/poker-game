import { useEffect, useMemo, useRef, useState } from 'react';
import type { BotDifficulty, BotStyle, GameState, PlayerMove, RoomState, ServerMsg } from '@poker/protocol';
import { Net } from './net';
import { invitationUrl, invitedRoom } from './invite';
import { Lobby } from './Lobby';
import { RoomPanel } from './RoomPanel';
import { Table } from './Table';
import { AuthPanel, type AuthState, loadAuth, saveAuth } from './AuthPanel';
import type { LeaderboardEntry } from '@poker/protocol';
import './styles.css';
import './anim.css';

type Screen = 'lobby' | 'room' | 'table';
type ChatLine = { fromName: string; text: string; isSystem?: boolean };
/** 头像上方的发言气泡：只显示最近几秒，key 变化时重播入场动画 */
type Bubble = { text: string; id: number };

export default function App() {
  const [invitation, setInvitation] = useState(() => invitedRoom(location.search));
  const netRef = useRef<Net | null>(null);
  if (!netRef.current) netRef.current = new Net('', invitation);
  const net = netRef.current;

  const [room, setRoom] = useState<RoomState | null>(null);
  const [state, setState] = useState<GameState | null>(null);
  const [chat, setChat] = useState<ChatLine[]>([]);
  const [bubbles, setBubbles] = useState<Record<string, Bubble>>({});
  const bubbleSeq = useRef(0);
  const bubbleTimers = useRef(new Map<string, number>());
  const [log, setLog] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<'connecting' | 'online' | 'offline'>('connecting');
  const [replaced, setReplaced] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [auth, setAuth] = useState<AuthState | null>(() => loadAuth());
  const [authError, setAuthError] = useState<string | null>(null);
  const [authBusy, setAuthBusy] = useState(false);
  const [leaderboard, setLeaderboard] = useState<LeaderboardEntry[] | null>(null);
  const [leaderboardTotal, setLeaderboardTotal] = useState(0);
  const [lan, setLan] = useState<string[]>([]);
  const code = room?.code;
  const inviteLink = useMemo(() => code ? invitationUrl(code, lan, location) : '', [code, lan]);
  useEffect(() => {
    if (!code || !invitation) return;
    // 成功进房后，离开或刷新时不再沿用旧邀请。
    const url = new URL(location.href);
    url.searchParams.delete('room');
    history.replaceState(history.state, '', url);
    setInvitation('');
  }, [code, invitation]);

  // 快速开局：创建房间 → 入座 → 补 3 个 AI（全部由 room_state 驱动，不依赖定时器）
  const quickRef = useRef<{ active: boolean; sent: boolean }>({ active: false, sent: false });

  useEffect(() => {
    const unsubStatus = net.onStatus((s) => {
      setReplaced(s.replaced);
      setStatus(s.connected ? 'online' : 'offline');
      const a = loadAuth();
      if (s.connected && a) net.send({ type: 'login', token: a.token });
      if (!s.connected) {
        setAuthBusy(false);
        setConnecting(false);
        quickRef.current.active = false;
      }
    });
    // 大厅初始榜单（游客也可见）；之后每手结算由 WS leaderboard 推送增量
    fetch('/api/info')
      .then((r) => r.json())
      .then((d: { lan?: string[] }) => setLan(d.lan ?? []))
      .catch(() => {});
    fetch('/api/leaderboard')
      .then((r) => r.json())
      .then((d: { entries: LeaderboardEntry[]; total: number }) => {
        setLeaderboard(d.entries);
        setLeaderboardTotal(d.total);
      })
      .catch(() => {});
    const unsub = net.subscribe((msg: ServerMsg) => {
      switch (msg.type) {
        case 'joined':
          setConnecting(false);
          setError(null);
          // 快速开局：进房立刻入座（room_state 里只有已入座的人，不能等它）
          if (quickRef.current.active) net.send({ type: 'sit', seat: -1 });
          break;
        case 'room_state':
          setRoom(msg.room);
          break;
        case 'game_state':
          setState(msg.state);
          break;
        case 'action_log':
          setLog((l) => [...l.slice(-200), msg.text]);
          break;
        case 'chat': {
          const isSystem = msg.from === 'system';
          setChat((c) => [...c.slice(-60), { fromName: msg.fromName, text: msg.text, isSystem }]);
          // 非系统消息：在该玩家头像上方显示最新一句话，6 秒后自动消失
          if (!isSystem && msg.from) {
            const key = msg.from;
            const id = ++bubbleSeq.current;
            setBubbles((b) => ({ ...b, [key]: { text: msg.text, id } }));
            const prev = bubbleTimers.current.get(key);
            if (prev) window.clearTimeout(prev);
            const t = window.setTimeout(() => {
              setBubbles((b) => {
                if (b[key]?.id !== id) return b; // 期间又说了新的一句，交给新定时器
                const next = { ...b };
                delete next[key];
                return next;
              });
              bubbleTimers.current.delete(key);
            }, 6000);
            bubbleTimers.current.set(key, t);
          }
          break;
        }
        case 'reconnect_failed':
          setRoom(null);
          setState(null);
          setConnecting(false);
          setError(msg.message);
          break;
        case 'error':
          setConnecting(false);
          quickRef.current.active = false;
          setError(msg.message);
          break;
        case 'auth_ok':
          setAuthBusy(false);
          setAuthError(null);
          if (msg.user) {
            const next: AuthState = {
              token: msg.token,
              username: msg.user.username,
              nick: msg.user.nick,
              avatar: msg.user.avatar,
              hands: msg.user.hands,
              wins: msg.user.wins,
              net: msg.user.net,
              buyin: msg.user.buyin,
            };
            saveAuth(next);
            setAuth(next);
          } else {
            saveAuth(null);
            setAuth(null);
          }
          break;
        case 'auth_fail':
          saveAuth(null);
          setAuth(null);
          setAuthBusy(false);
          setAuthError(msg.message);
          break;
        case 'leaderboard':
          setLeaderboard(msg.entries);
          setLeaderboardTotal(msg.total);
          break;
      }
    });
    net.connect();
    return () => {
      unsub();
      unsubStatus();
    };
  }, [net]);

  useEffect(() => {
    if (!error) return;
    const t = setTimeout(() => setError(null), 4000);
    return () => clearTimeout(t);
  }, [error]);

  // 快速开局：房间状态每次推送时推进一小步
  useEffect(() => {
    const q = quickRef.current;
    if (!q.active || !room) return;
    const meP = room.players.find((p) => p.id === net.playerId);
    if (!meP) return;
    if (meP.seat === null || meP.seat < 0) {
      net.send({ type: 'sit', seat: -1 });
      return;
    }
    if (!q.sent) {
      q.sent = true;
      const picks: Array<[BotStyle, BotDifficulty]> = [
        ['tag', 'normal'],
        ['lag', 'normal'],
        ['calling-station', 'hard'],
      ];
      for (const [style, difficulty] of picks.slice(room.players.filter((p) => p.isBot).length)) {
        net.send({ type: 'add_bot', seat: -1, style, difficulty });
      }
    }
    const bots = room.players.filter((p) => p.isBot).length;
    if (bots >= 3) {
      // 快速开局最后一步：替玩家点「准备」，立刻发牌
      if (!meP.ready) net.send({ type: 'start_hand' });
      q.active = false;
    }
  }, [room, net]);

  const enter = (name: string, avatar: string, mode: 'create' | 'join', code?: string) => {
    setConnecting(true);
    setError(null);
    setChat([]);
    setLog([]);
    const ok =
      mode === 'create' ? net.send({ type: 'create_room', name, avatar }) : net.send({ type: 'join_room', name, avatar, code: code ?? '' });
    if (!ok) setConnecting(false);
  };

  const quickStart = (name: string, avatar: string) => {
    quickRef.current = { active: true, sent: false };
    enter(name, avatar, 'create');
  };

  const sendAct = (move: PlayerMove) => net.send({ type: 'act', move });
  const sendChat = (text: string) => net.send({ type: 'chat', text });

  const login = (username: string, password: string) => {
    setAuthBusy(true);
    setAuthError(null);
    const ok = net.send({
      type: 'login',
      username,
      password,
      nick: localStorage.getItem('poker.name') ?? undefined,
      avatar: localStorage.getItem('poker.avatar') ?? undefined,
    });
    if (!ok) {
      setAuthBusy(false);
      setAuthError('尚未连接到服务器');
    }
  };
  const logout = () => {
    saveAuth(null);
    setAuth(null);
    net.send({ type: 'logout' });
    if (room) fetch('/api/leaderboard').then((r) => r.json()).then((d) => { setLeaderboard(d.entries); setLeaderboardTotal(d.total); }).catch(() => {});
  };
  const changeProfile = (patch: { nick?: string; avatar?: string }) => {
    if (!auth) return;
    net.send({ type: 'login', token: auth.token, nick: patch.nick ?? auth.nick, avatar: patch.avatar ?? auth.avatar });
  };

  const me = room?.players.find((p) => p.id === net.playerId);
  const seated = !!me && me.seat !== null && me.seat >= 0;
  const screen: Screen = !room ? 'lobby' : !seated ? 'room' : 'table';
  // 准备制开局：还差哪些入座的在线真人没点「准备」
  const waitingFor =
    room?.players
      .filter((p) => !p.isBot && p.id !== net.playerId && p.seat !== null && p.seat >= 0 && p.connected && p.stack > 0 && !p.ready)
      .map((p) => p.name) ?? [];
  const meReady = !!me?.ready;

  if (replaced) return <div className="center-msg">已在其他页面恢复牌局。刷新此页可重新接管。</div>;

  return (
    <>
      {screen === 'lobby' && (
        <Lobby
          inviteCode={invitation}
          onDone={enter}
          onQuickStart={quickStart}
          error={error}
          connecting={connecting}
          status={status}
          auth={auth}
          authError={authError}
          authBusy={authBusy}
          onLogin={login}
          onLogout={logout}
          onProfileChange={changeProfile}
          leaderboard={leaderboard}
          leaderboardTotal={leaderboardTotal}
        />
      )}
      {screen === 'room' && room && (
        <RoomPanel
          room={room}
          me={net.playerId ?? ''}
          inviteLink={inviteLink}
          onSit={(seat) => net.send({ type: 'sit', seat })}
          onStandUp={() => net.send({ type: 'stand_up' })}
          onAddBot={(seat, style, difficulty) => net.send({ type: 'add_bot', seat, style, difficulty })}
          onRemoveBot={(seat) => net.send({ type: 'remove_bot', seat })}
          onStart={() => net.send({ type: 'start_hand' })}
          onSetBlinds={(sb, bb) => net.send({ type: 'set_blinds', sb, bb })}
          onLeave={() => {
            net.send({ type: 'leave_seat' });
            net.forgetRoom();
            setRoom(null);
            setState(null);
            setBubbles({});
          }}
        />
      )}
      {screen === 'table' && room && state && (
        <Table
          state={state}
          roomCode={room.code}
          inviteLink={inviteLink}
          chat={chat}
          bubbles={bubbles}
          log={log}
          onAct={sendAct}
          onChat={sendChat}
          onReady={() => net.send({ type: 'start_hand' })}
          meReady={meReady}
          waitingFor={waitingFor}
          onLeave={() => {
            net.send({ type: 'stand_up' });
          }}
          onRebuy={(amount) => net.send(amount === undefined ? { type: 'rebuy' } : { type: 'rebuy', amount })}
          onSit={(seat) => net.send({ type: 'sit', seat })}
          onAddBot={(seat) => net.send({ type: 'add_bot', seat, style: 'tag', difficulty: 'normal' })}
          onAddBotStyle={(style, difficulty) => net.send({ type: 'add_bot', seat: -1, style, difficulty })}
          canAddBot={room?.hostId === net.playerId}
          rebuyRule={room?.rebuy ?? null}
          auth={auth}
          onLogout={logout}
          leaderboard={leaderboard}
          leaderboardTotal={leaderboardTotal}
        />
      )}
      {screen === 'table' && !state && room && <div className="center-msg">正在连接牌桌…</div>}
      {error && screen !== 'lobby' && <div className="toast">{error}</div>}
      {status === 'offline' && screen === 'table' && <div className="toast warn">连接已断开，正在重连…</div>}
    </>
  );
}
