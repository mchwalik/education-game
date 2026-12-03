import { describe, expect, it } from 'vitest';
import { batchOf, expandRange, parseSid, plan, readBatches, toRanges } from '../src/plan';
import { ipAllowed, ipInCidr, safeEqual } from '../src/http';
import { makeManifest } from './helpers';

describe('reguła wyprzedzenia', () => {
  const batches = readBatches(
    makeManifest('45', ['ready', 'pending', 'pending', 'pending', 'pending', 'pending']),
  )!;

  it('parsuje identyfikatory zdań z pipeline’u', () => {
    expect(parseSid('g45:c01:s0001')).toEqual({ book: '45', chapter: 1, sentence: 1 });
    expect(parseSid('g45:c1:s1')).toEqual({ book: '45', chapter: 1, sentence: 1 });
    expect(parseSid('45:c01:s0001')).toBeNull();
    expect(parseSid('g45:c01:s0001; DROP')).toBeNull();
    expect(parseSid(12)).toBeNull();
  });

  it('znajduje batch zdania (także na granicach)', () => {
    expect(batchOf(batches, parseSid('g45:c01:s0001')!)).toBe(1);
    expect(batchOf(batches, parseSid('g45:c01:s0060')!)).toBe(1);
    expect(batchOf(batches, parseSid('g45:c02:s0001')!)).toBe(2);
    expect(batchOf(batches, parseSid('g45:c06:s0250')!)).toBe(6);
    expect(batchOf(batches, parseSid('g45:c07:s0001')!)).toBe(0);
  });

  it('k=0 (przed startem) -> okno 1..2', () => {
    expect(plan(batches, 0, 2)).toEqual({ k: 0, window: [1, 2], pending: [2], processing: [] });
  });

  it('k=3 -> okno 1..5; okno nie wychodzi poza koniec książki', () => {
    expect(plan(batches, 3, 2).window).toEqual([1, 2, 3, 4, 5]);
    expect(plan(batches, 6, 2).window).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('pomija ready i processing', () => {
    const b = readBatches(makeManifest('45', ['ready', 'processing', 'ready', 'pending']))!;
    expect(plan(b, 2, 2)).toMatchObject({ pending: [4], processing: [2] });
  });

  it('odrzuca manifest bez batches albo z błędnymi polami', () => {
    expect(readBatches({})).toBeNull();
    expect(readBatches({ batches: [] })).toBeNull();
    expect(
      readBatches({ batches: [{ n: 0, first_sid: 'g45:c01:s0001', last_sid: 'g45:c01:s0002' }] }),
    ).toBeNull();
    expect(
      readBatches({ batches: [{ n: 1, first_sid: 'x', last_sid: 'g45:c01:s0002' }] }),
    ).toBeNull();
  });

  it('zakresy dla workflow', () => {
    expect(toRanges([5, 3, 4, 8])).toEqual(['3-5', '8']);
    expect(toRanges([2])).toEqual(['2']);
    expect(expandRange('3-5')).toEqual([3, 4, 5]);
    expect(expandRange('x')).toEqual([]);
  });
});

describe('narzędzia HTTP', () => {
  it('CIDR IPv4 i IPv6', () => {
    expect(ipInCidr('160.79.104.1', '160.79.104.0/21')).toBe(true);
    expect(ipInCidr('160.79.111.255', '160.79.104.0/21')).toBe(true);
    expect(ipInCidr('160.79.112.0', '160.79.104.0/21')).toBe(false);
    expect(ipInCidr('153.61.223.9', '153.61.208.0/20')).toBe(true);
    expect(ipInCidr('2607:6bc0::10', '2607:6bc0::/48')).toBe(true);
    expect(ipInCidr('2607:6bc1::10', '2607:6bc0::/48')).toBe(false);
    expect(ipInCidr('2607:6bc0::10', '160.79.104.0/21')).toBe(false);
    expect(ipAllowed(null, ['160.79.104.0/21'])).toBe(false);
    expect(ipAllowed('1.2.3.4', [])).toBe(false);
    expect(ipAllowed('1.2.3.4', ['*'])).toBe(true);
  });

  it('porównanie sekretów', () => {
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abc', 'abd')).toBe(false);
    expect(safeEqual('abc', 'abcd')).toBe(false);
    expect(safeEqual('', '')).toBe(false);
  });
});
