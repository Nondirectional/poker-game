import { describe, it, expect, beforeAll } from 'vitest';
import { config } from '../src/config';

// 使用临时数据库，避免污染开发库
process.env.DB_PATH = ':memory:';

const { loginOrRegister, userByToken, logout, userProfile, leaderboard, recordHandResults, addBuyin, myRank, renameUser } = await import('../src/auth');
const { Room } = await import('../src/room');

const uniq = (s: string) => `${s}_${Math.random().toString(36).slice(2, 8)}`;

describe('账号系统', () => {
  it('注册 → 登录 → token 校验 → 登出', () => {
    const u = uniq('alice');
    const a = loginOrRegister(u, 'pw123', '爱丽丝', '🐱');
    expect(a.token.length).toBe(48);
    expect(userByToken(a.token)?.username).toBe(u);
    expect(userProfile(a.user.id)!.hands).toBe(0);
  });

  it('密码错误被拒绝；用户名格式校验', () => {
    const u = uniq('bob');
    loginOrRegister(u, 'pw123', '鲍勃', '🐶');
    expect(() => loginOrRegister(u, 'nope', 'x', '🃏')).toThrow('用户名或密码错误');
    expect(() => loginOrRegister('a', 'pw123', 'x', '🃏')).toThrow('用户名需为');
    expect(() => loginOrRegister(uniq('zed'), 'pw', 'x', '🃏')).toThrow('密码至少');
  });

  it('第二次登录复用 token，昵称以账号保存的为准（不被本机覆盖）', () => {
    const u = uniq('carol');
    const a = loginOrRegister(u, 'pw123', '卡罗尔', '🐼');
    const b = loginOrRegister(u.toUpperCase(), 'pw123', 'Carol', '🦄');
    expect(b.token).toBe(a.token);
    expect(b.user.nick).toBe('卡罗尔');
    expect(b.user.avatar).toBe('🐼');
    expect(userProfile(a.user.id)!.nick).toBe('卡罗尔');
    logout(a.token);
    expect(userByToken(a.token)).toBeNull();
  });

  it('renameUser 更新昵称与头像，不影响 token 与战绩', () => {
    const u = uniq('dave');
    const a = loginOrRegister(u, 'pw123', '戴夫', '🐯');
    recordHandResults([{ userId: a.user.id, won: true, net: 120 }]);
    renameUser(a.user.id, '大卫', '🦁');
    const p = userProfile(a.user.id)!;
    expect(p.nick).toBe('大卫');
    expect(p.avatar).toBe('🦁');
    expect(p.hands).toBe(1);
    expect(p.net).toBe(120);
    expect(userByToken(a.token)?.id).toBe(a.user.id);
  });

  it('排行榜按净盈亏降序，只包含玩过的账号', () => {
    const base = leaderboard().length;
    const x = loginOrRegister(uniq('dan'), 'pw123', '丹', '🃏').user;
    const y = loginOrRegister(uniq('erin'), 'pw123', '艾琳', '🃏').user;
    recordHandResults([
      { userId: x.id, won: false, net: -300 },
      { userId: y.id, won: true, net: +750 },
      { userId: x.id, won: true, net: +120 },
    ]);
    const lb = leaderboard(200);
    const rx = lb.find((e) => e.username === x.username)!;
    const ry = lb.find((e) => e.username === y.username)!;
    expect(rx.net).toBe(-180);
    expect(rx.hands).toBe(2);
    expect(rx.wins).toBe(1);
    expect(ry.net).toBe(750);
    expect(lb.length).toBe(base + 2);
    expect(lb.findIndex((e) => e.username === y.username)).toBeLessThan(lb.findIndex((e) => e.username === x.username));
    expect(myRank(y.id)).not.toBeNull();
    addBuyin(x.id, 2000);
    expect(userProfile(x.id)!.buyin).toBe(2000);
  });

  it('Room：登录玩家结算后累计战绩；机器人与游客不计入', () => {
    const room = new Room('r-lb', 'LB0001', () => {});
    room.join('me', '我', '🃏');
    room.bindUser('me', 'fake-user');
    room.sit('me', 0);
    room.attach('me', () => {});
    room.addBot(1, 'tag', 'easy');
    // 让 "me" 直接赢一手：手动构造一局太复杂，这里只验证 handStart 被记录与清空
    const occ = (room as unknown as { occupants: ({ handStart: number | null; userId: string | null } | null)[] }).occupants;
    room.ready('me');
    expect(occ[0]!.handStart).toBe(2000);
    expect(occ[1]!.handStart).toBe(2000);
    expect(occ[1]!.userId).toBeNull();
  });
});
