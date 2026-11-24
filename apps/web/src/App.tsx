import { useEffect, useRef, useState } from 'react';
import type { GameState, PlayerMove, RoomState, ServerMsg } from '@poker/protocol';
import { Net } from './net';
import { Lobby } from './Lobby';
import { RoomPanel } from './RoomPanel';
import { Table } from './Table';

type Screen = 'lobby' | 'room' | 'table';
type ChatLine = { fromName: string; text: string; isSystem?: boolean };

export default function App() {
  const netRef = useRef<Net | null>(null);
  if (!netRef.current) netRef.current = new Net('');
  const net = netRef.current;

  const [room, setRoom] = useState<RoomState | null>(null);
  const [state, setState] = useState<GameState | null>(null);
  const [chat, setChat] = useState<ChatLine[]>([]);
  const [log, setLog] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<'connecting' | 'online' | 'offline'>('connecting');
  const [connecting, setConnecting] = useState(false);

  useEffect(() => {
    net.connect();
    net.onStatus((s) => {
      setStatus(s.connected ? 'online' : 'offline');
    });
    const unsub = net.subscribe((msg: ServerMsg) => {
      switch (msg.type) {
        case 'joined':
          setConnecting(false);
          setError(null);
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
        case 'chat':
          setChat((c) => [...c.slice(-60), { fromName: msg.fromName, text: msg.text, isSystem: msg.from === 'system' }]);
          break;
        case 'error':
          setError(msg.message);
          break;
      }
    });
    return unsub;
  }, [net]);

  useEffect(() => {
    if (!error) return;
    const t = setTimeout(() => setError(null), 4000);
    return () => clearTimeout(t);
  }, [error]);

  const enter = (name: string, avatar: string, mode: 'create' | 'join', code?: string) => {
    setConnecting(true);
    setError(null);
    setChat([]);
    setLog([]);
    const ok =
      mode === 'create' ? net.send({ type: 'create_room', name, avatar }) : net.send({ type: 'join_room', name, avatar, code: code ?? '' });
    if (!ok) setConnecting(false);
  };

  const sendAct = (move: PlayerMove) => net.send({ type: 'act', move });
  const sendChat = (text: string) => net.send({ type: 'chat', text });

  const me = room?.players.find((p) => p.id === net.playerId);
  const seated = !!me && me.seat !== null && me.seat >= 0;
  const screen: Screen = !room ? 'lobby' : !seated ? 'room' : 'table';

  return (
    <>
      {screen === 'lobby' && <Lobby onDone={enter} error={error} connecting={connecting || status === 'connecting'} />}
      {screen === 'room' && room && (
        <RoomPanel
          room={room}
          me={net.playerId ?? ''}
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
          }}
        />
      )}
      {screen === 'table' && state && (
        <Table
          state={state}
          chat={chat}
          log={log}
          onAct={sendAct}
          onChat={sendChat}
          onReady={() => net.send({ type: 'start_hand' })}
          onLeave={() => {
            net.send({ type: 'stand_up' });
          }}
          onRebuy={() => net.send({ type: 'rebuy' })}
          onOpenRoom={() => net.send({ type: 'stand_up' })}
          onSit={(seat) => net.send({ type: 'sit', seat })}
          onAddBot={(seat) => net.send({ type: 'add_bot', seat, style: 'tag', difficulty: 'normal' })}
          onAddBotStyle={(style, difficulty) => {
            const taken = new Set(state.seats.filter((s) => s.playerId).map((s) => s.index));
            const free = state.seats.map((s) => s.index).find((i) => !taken.has(i));
            if (free !== undefined) net.send({ type: 'add_bot', seat: free, style, difficulty });
          }}
          canAddBot={room?.hostId === net.playerId && !state.showdown}
        />
      )}
      {screen === 'table' && !state && room && <div className="center-msg">正在连接牌桌…</div>}
      {error && screen === 'table' && <div className="toast">{error}</div>}
      {status === 'offline' && screen === 'table' && <div className="toast warn">连接已断开，正在重连…</div>}
    </>
  );
}
