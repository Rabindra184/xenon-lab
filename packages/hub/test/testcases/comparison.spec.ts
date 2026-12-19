/** The pure parts of comparing builds (docs/adr/0064): repositories, limits and cursors. */
import { expect } from 'chai';
import {
  COMPARISON_LIMITS,
  comparisonLimitsFromEnv,
  passRate,
  sameRepository,
} from '../../src/testcases/comparison';
import { bindingOf, decodeCursor, encodeCursor } from '../../src/testcases/listCursor';

describe('Comparing builds: the rules', () => {
  describe('whether two builds are of one repository', () => {
    const ONE = [
      'acme/shop',
      'acme/shop.git',
      'https://github.com/acme/shop',
      'https://GitHub.com/acme/shop.git',
      'https://github.com/acme/shop/',
      'https://token@github.com/acme/shop',
      'git@github.com:acme/shop.git',
      'ssh://git@github.com/acme/shop.git',
      'github.com/acme/shop',
      'github.com:acme/shop.git',
      '  acme/shop  ',
    ];

    it('takes the usual ways to write one repository as the same', () => {
      for (const a of ONE)
        for (const b of ONE) expect(sameRepository(a, b), `${a} ${b}`).to.be.true;
      expect(sameRepository('git@gitlab.example:a/b/c.git', 'https://gitlab.example/a/b/c')).to.be
        .true;
    });

    it('reads a dotted first part as a host or a group, whichever the other one shows', () => {
      const group = 'my.group/sub/repo';
      expect(sameRepository(group, 'https://gitlab.com/my.group/sub/repo')).to.be.true;
      expect(sameRepository(group, 'https://my.group/sub/repo')).to.be.true;
      expect(sameRepository(group, 'https://gitlab.com/other/sub/repo')).to.be.false;
    });

    it('tells different ones apart, by owner, name, host or the case of a path', () => {
      for (const [a, b] of [
        ['acme/shop', 'acme/pay'],
        ['acme/shop', 'other/shop'],
        ['https://github.com/acme/shop', 'https://gitlab.com/acme/shop'],
        ['acme/shop', 'acme/Shop'],
        ['github.com/acme/shop', 'gitlab.com/acme/shop'],
        ['acme.io/shop', 'other.io/shop'],
        ['acme/shop', 'the shop'],
        ['the shop', 'The Shop'],
      ]) {
        expect(sameRepository(a, b), `${a} ${b}`).to.be.false;
        expect(sameRepository(b, a), `${b} ${a}`).to.be.false;
      }
    });

    it('takes equal text in no known form as the same, and does not guess about a missing one', () => {
      expect(sameRepository('the shop', 'the shop')).to.be.true;
      for (const none of [undefined, null, '', '  ']) {
        expect(sameRepository(none, 'acme/shop')).to.equal(null);
        expect(sameRepository('acme/shop', none)).to.equal(null);
        expect(sameRepository(none, none)).to.equal(null);
      }
    });
  });

  it('has no pass rate without a verdict', () => {
    expect(passRate(0, 0)).to.equal(null);
    expect(passRate(0, 3)).to.equal(0);
    expect(passRate(2, 3)).to.equal(0.4);
  });

  it('reads its limits from the environment, and names a value it cannot use', () => {
    expect(comparisonLimitsFromEnv({})).to.deep.equal({ limits: COMPARISON_LIMITS, refused: [] });
    expect(
      comparisonLimitsFromEnv({
        XENON_COMPARISON_TIMEOUT_MS: ' 2500 ',
        XENON_COMPARISON_CONCURRENCY: '2',
      }),
    ).to.deep.equal({ limits: { timeoutMs: 2500, concurrent: 2 }, refused: [] });
    for (const bad of ['0', '-1', '1.5', '1e3', '9999999', 'ten']) {
      const { limits, refused } = comparisonLimitsFromEnv({
        XENON_COMPARISON_TIMEOUT_MS: bad,
        XENON_COMPARISON_CONCURRENCY: bad,
      });
      expect(limits, bad).to.deep.equal(COMPARISON_LIMITS);
      expect(refused, bad).to.have.length(2);
    }
  });

  describe('a cursor', () => {
    const h = bindingOf('build-104', 'build-105');
    const good = { h, f: '-12345678901234567890', r: 3, t: 'Shop#checkout', v: 'android' };

    it('holds the longest key the Hub stores, in any script', () => {
      for (const unit of ['a', '\u0001', '"', 'デ', '😀']) {
        const fill = (n: number) => unit.repeat(Math.floor(n / unit.length));
        const c = { ...good, f: `-${'9'.repeat(40)}`, t: fill(512), v: fill(100) };
        expect(decodeCursor(encodeCursor(c), h), JSON.stringify(unit)).to.deep.equal(c);
      }
    });

    it('is refused for another list, other filters, or when it is not one at all', () => {
      expect(decodeCursor(encodeCursor(good), bindingOf('build-104', 'build-106'))).to.equal(null);
      expect(bindingOf('a', 'bc')).to.not.equal(bindingOf('ab', 'c'));
      const raw = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
      for (const bad of [
        '',
        'not a cursor',
        '!!!',
        'x'.repeat(10_000),
        raw(null),
        raw([]),
        raw('text'),
        raw({}),
        raw({ ...good, f: 12 }),
        raw({ ...good, f: "1'; --" }),
        raw({ ...good, r: 1.5 }),
        raw({ ...good, r: -1 }),
        raw({ ...good, r: '1' }),
        raw({ ...good, t: 'a\u0000b' }),
        raw({ ...good, t: 'a'.repeat(513) }),
        raw({ ...good, v: 'a'.repeat(101) }),
        raw({ ...good, v: undefined }),
      ]) {
        expect(decodeCursor(bad, h), bad.slice(0, 60)).to.equal(null);
      }
    });
  });
});
