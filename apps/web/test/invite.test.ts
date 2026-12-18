import { afterEach, describe, expect, it, vi } from 'vitest';
import { invitationUrl, invitedRoom, isLocalHost } from '../src/invite';
import { Net } from '../src/net';

describe('房间邀请', () => {
  it('保留对外访问的协议、域名、端口和路径，只分享房间码', () => {
    const page = new URL('https://poker.example:8443/game/?token=private&room=OLD123#me');
    const link = invitationUrl('ABC2DE', ['172.18.0.2'], page);
    expect(link).toBe('https://poker.example:8443/game/?room=ABC2DE');
    expect(invitedRoom(new URL(link).search)).toBe('ABC2DE');
  });

  it.each(['localhost', '127.0.0.1', '[::1]'])('在 %s 打开时优先使用局域网地址', host => {
    const page = new URL(`http://${host}:8787/`);
    expect(invitationUrl('ABC2DE', ['192.168.1.100'], page)).toBe('http://192.168.1.100:8787/?room=ABC2DE');
  });

  it('未获取局域网地址时标记仅本机可用，外部地址不受影响', () => {
    const host = (url: string) => new URL(invitationUrl('ABC2DE', [], new URL(url))).hostname;
    expect(isLocalHost(host('http://localhost:8787'))).toBe(true);
    expect(isLocalHost(host('http://10.0.0.2:8787'))).toBe(false);
  });

  it('接受小写和前后空格，忽略错误或缺失的房间码', () => {
    expect(invitedRoom('?room=%20abc2de%20')).toBe('ABC2DE');
    for (const query of ['', '?room=ABCD', '?room=ABC2DEF', '?room=AB/2DE', '?code=ABC2DE']) {
      expect(invitedRoom(query)).toBe('');
    }
  });
});

describe('邀请与断线重连', () => {
  afterEach(() => vi.unstubAllGlobals());

  function open(invite: string) {
    const saved = { code: 'ABC2DE', playerId: 'player', resumeKey: 'secret' };
    const removeItem = vi.fn();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => key === 'poker.resume' ? JSON.stringify(saved) : null,
      removeItem,
    });
    vi.stubGlobal('location', new URL('http://localhost:8787/'));
    const send = vi.fn();
    let socket: EventTarget;
    vi.stubGlobal('WebSocket', class extends EventTarget {
      static OPEN = 1;
      readyState = 1;
      send = send;
      constructor() { super(); socket = this; }
    });
    new Net('', invite).connect();
    socket!.dispatchEvent(new Event('open'));
    return { send, removeItem };
  }

  it('收到其他房间邀请时不自动返回原房间，也不提前删除旧凭证', () => {
    const { send, removeItem } = open('DEF3GH');
    expect(send).not.toHaveBeenCalled();
    expect(removeItem).not.toHaveBeenCalled();
  });

  it.each(['', 'ABC2DE'])('没有邀请或邀请指向原房间时恢复原座位 [%s]', invite => {
    const { send } = open(invite);
    expect(JSON.parse(send.mock.calls[0]![0])).toMatchObject({ type: 'reconnect', code: 'ABC2DE', resumeKey: 'secret' });
  });
});
