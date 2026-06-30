import { describe, it, expect, vi } from 'vitest';
import Keyframe, { KeyframePool } from './Keyframe.js';

// ── Easing bank fixtures ──
const linear = (t) => t;
const quad   = (t) => t * t;
const half   = () => 0.5;        // Static — handy for checking which segment was sampled
const bank   = [quad, half];     // bank[0] = quad, bank[1] = half

describe('@zakkster/lite-keyframe', () => {

    describe('Keyframe (single instance)', () => {

        // ── setBank ──────────────────────────────────────────────────────────
        describe('setBank', () => {
            it('rejects non-array banks loudly', () => {
                const kf = new Keyframe(4);
                expect(() => kf.setBank({})).toThrow(/must be an array/);
                expect(() => kf.setBank(null)).toThrow(/must be an array/);
                expect(() => kf.setBank('linear')).toThrow(/must be an array/);
            });

            it('rejects banks larger than Int8 capacity', () => {
                const kf = new Keyframe(4);
                expect(() => kf.setBank(new Array(128).fill(linear))).toThrow(/exceeds Int8 capacity/);
                // 127 must still pass (the boundary)
                expect(() => kf.setBank(new Array(127).fill(linear))).not.toThrow();
            });

            it('returns this for fluent chaining', () => {
                const kf = new Keyframe(4);
                expect(kf.setBank([linear])).toBe(kf);
            });
        });

        // ── addKey validation ────────────────────────────────────────────────
        describe('addKey validation', () => {
            it('rejects NaN time', () => {
                const kf = new Keyframe(4);
                expect(() => kf.addKey(NaN, 100)).toThrow(/must be finite/);
            });

            it('rejects Infinity time', () => {
                const kf = new Keyframe(4);
                expect(() => kf.addKey(Infinity, 100)).toThrow(/must be finite/);
                expect(() => kf.addKey(-Infinity, 100)).toThrow(/must be finite/);
            });

            it('rejects non-integer easeIdx', () => {
                const kf = new Keyframe(4);
                expect(() => kf.addKey(0, 100, 1.5)).toThrow(/must be an integer in \[-1, 127\]/);
            });

            it('rejects easeIdx out of Int8 range', () => {
                const kf = new Keyframe(4);
                expect(() => kf.addKey(0, 100, -2)).toThrow(/\[-1, 127\]/);
                expect(() => kf.addKey(0, 100, 128)).toThrow(/\[-1, 127\]/);
            });

            it('rejects easeIdx >= 0 when no bank is set', () => {
                const kf = new Keyframe(4);
                expect(() => kf.addKey(0, 100, 0))
                    .toThrow(/requires a bank with at least 1 entries/);
            });

            it('rejects easeIdx >= bank.length even when bank exists', () => {
                const kf = new Keyframe(4).setBank([linear, quad]);
                expect(() => kf.addKey(0, 100, 5))
                    .toThrow(/requires a bank with at least 6 entries/);
                // boundary: index 1 is valid, index 2 is not
                expect(() => kf.addKey(0, 100, 1)).not.toThrow();
                expect(() => kf.addKey(0.5, 200, 2)).toThrow(/at least 3 entries/);
            });

            it('returns -1 when timeline is full', () => {
                const kf = new Keyframe(2);
                expect(kf.addKey(0, 0)).toBe(0);
                expect(kf.addKey(1, 100)).toBe(1);
                expect(kf.addKey(2, 200)).toBe(-1);
                expect(kf.keyCount).toBe(2);
            });
        });

        // ── insertion sort ───────────────────────────────────────────────────
        describe('insertion sort', () => {
            it('keeps times sorted regardless of insert order', () => {
                const kf = new Keyframe(4);
                kf.addKey(1.0, 100);
                kf.addKey(0.0, 0);
                kf.addKey(0.5, 50);

                expect(Array.from(kf._times.subarray(0, 3))).toEqual([0.0, 0.5, 1.0]);
                expect(Array.from(kf._values.subarray(0, 3))).toEqual([0, 50, 100]);
            });

            it('handles a full reverse-order insertion (worst case)', () => {
                const kf = new Keyframe(5);
                kf.addKey(4, 40);
                kf.addKey(3, 30);
                kf.addKey(2, 20);
                kf.addKey(1, 10);
                kf.addKey(0, 0);

                expect(Array.from(kf._times.subarray(0, 5))).toEqual([0, 1, 2, 3, 4]);
                expect(Array.from(kf._values.subarray(0, 5))).toEqual([0, 10, 20, 30, 40]);
            });

            it('returns the actual slot index the key landed in', () => {
                const kf = new Keyframe(4);
                expect(kf.addKey(1.0, 100)).toBe(0);   // appended
                expect(kf.addKey(0.0, 0)).toBe(0);     // inserted at front
                expect(kf.addKey(0.5, 50)).toBe(1);    // inserted in middle
            });
        });

        // ── eval ─────────────────────────────────────────────────────────────
        describe('eval', () => {
            it('linearly interpolates segments by default', () => {
                const kf = new Keyframe(4);
                kf.addKey(0, 0);
                kf.addKey(1, 100);
                expect(kf.eval(0.5)).toBe(50);
                expect(kf.eval(0.25)).toBe(25);
            });

            it('applies bank ease to a single segment', () => {
                const kf = new Keyframe(4).setBank(bank);
                kf.addKey(0, 0, -1);
                kf.addKey(1, 100, 0); // quad ease into key 1

                // localT at t=0.5 is 0.5; quad(0.5) = 0.25; 0 + (100-0)*0.25 = 25
                expect(kf.eval(0.5)).toBe(25);
            });

            it('chains multi-segment timelines correctly', () => {
                const kf = new Keyframe(4).setBank(bank);
                kf.addKey(0.0, 0, -1);
                kf.addKey(0.5, 100, -1);  // linear to 100
                kf.addKey(1.0, 200, 0);   // quad to 200

                expect(kf.eval(0.25)).toBe(50);   // halfway through linear segment
                expect(kf.eval(0.75)).toBe(125);  // localT=0.5, quad=0.25, 100+(100*0.25)
            });

            it('actually invokes the bank function with the local segment t', () => {
                const probe = vi.fn((t) => t);
                const kf = new Keyframe(4).setBank([probe]);
                kf.addKey(0.5, 0, -1);
                kf.addKey(1.0, 100, 0);

                kf.eval(0.75); // halfway through second segment
                expect(probe).toHaveBeenCalledTimes(1);
                expect(probe.mock.calls[0][0]).toBeCloseTo(0.5, 5);
            });

            it('clamps below first key and above last key', () => {
                const kf = new Keyframe(4);
                kf.addKey(0, 0);
                kf.addKey(1, 100);
                expect(kf.eval(-1)).toBe(0);
                expect(kf.eval(2)).toBe(100);
            });

            it('returns first value on NaN input', () => {
                const kf = new Keyframe(4);
                kf.addKey(0, 42);
                kf.addKey(1, 100);
                expect(kf.eval(NaN)).toBe(42);
            });

            it('returns 0 for an empty timeline', () => {
                expect(new Keyframe(4).eval(0.5)).toBe(0);
            });

            it('returns the only value for a 1-key timeline at any t', () => {
                const kf = new Keyframe(4);
                kf.addKey(0, 42);
                expect(kf.eval(-1)).toBe(42);
                expect(kf.eval(0.5)).toBe(42);
                expect(kf.eval(2)).toBe(42);
            });

            it('snaps to segment-start value on zero-duration segment (no NaN)', () => {
                const kf = new Keyframe(4);
                kf.addKey(0, 0);
                kf.addKey(0.5, 50);
                kf.addKey(0.5, 999);  // duplicate time → zero-duration segment 1
                kf.addKey(1.0, 100);
                // Eval at t=0.5 should not produce NaN
                const v = kf.eval(0.5);
                expect(Number.isFinite(v)).toBe(true);
            });
        });

        // ── cursor behavior ──────────────────────────────────────────────────
        describe('cursor', () => {
            it('stays put across steady-state forward play (no rewind)', () => {
                const kf = new Keyframe(8);
                kf.addKey(0.0, 0);
                kf.addKey(0.3, 30);
                kf.addKey(0.7, 70);
                kf.addKey(1.0, 100);

                kf.eval(0.10); expect(kf._cursor[0]).toBe(0);
                kf.eval(0.20); expect(kf._cursor[0]).toBe(0); // still in segment 0
                kf.eval(0.40); expect(kf._cursor[0]).toBe(1); // advance-1
                kf.eval(0.60); expect(kf._cursor[0]).toBe(1); // stay
                kf.eval(0.85); expect(kf._cursor[0]).toBe(2); // advance-1
            });

            it('handles advance-2 (frame skip) without dropping to cold path', () => {
                const kf = new Keyframe(8);
                kf.addKey(0.0, 0);
                kf.addKey(0.2, 20);
                kf.addKey(0.4, 40);
                kf.addKey(0.6, 60);
                kf.addKey(0.8, 80);

                kf.eval(0.10);                 // cursor=0, segment 0
                expect(kf._cursor[0]).toBe(0);
                kf.eval(0.55);                 // skip from segment 0 → segment 2 (advance-2)
                expect(kf._cursor[0]).toBe(2);
                expect(kf.eval(0.55)).toBeCloseTo(55, 5);
            });

            it('falls back to cold-path scan on hard rewind', () => {
                const kf = new Keyframe(8);
                kf.addKey(0, 0);
                kf.addKey(0.5, 50);
                kf.addKey(1.0, 100);

                kf.eval(0.6);  // cursor → 1
                expect(kf._cursor[0]).toBe(1);
                expect(kf.eval(0.1)).toBe(10);
                expect(kf._cursor[0]).toBe(0); // recovered
            });

            it('uses binary search for n > 16 keys', () => {
                const kf = new Keyframe(20);
                for (let i = 0; i < 20; i++) kf.addKey(i / 19, i * 5);
                // forward eval at the very end should still resolve correctly
                expect(kf.eval(1.0)).toBe(95);
                // hard rewind to beginning - exercises binarySearch path
                kf.eval(0.95);
                expect(kf.eval(0.05)).toBeCloseTo(4.75, 5);
            });
        });

        // ── setKey ───────────────────────────────────────────────────────────
        describe('setKey', () => {
            it('writes a slot directly and bumps key count', () => {
                const kf = new Keyframe(4);
                kf.setKey(0, 0.0, 0);
                kf.setKey(1, 1.0, 100);
                expect(kf.keyCount).toBe(2);
                expect(kf.eval(0.5)).toBe(50);
            });

            it('rejects NaN/Infinity time the same way addKey does', () => {
                const kf = new Keyframe(4);
                expect(() => kf.setKey(0, NaN, 100)).toThrow(/must be finite/);
                expect(() => kf.setKey(0, Infinity, 100)).toThrow(/must be finite/);
            });

            it('silently ignores out-of-range slot index', () => {
                const kf = new Keyframe(4);
                expect(() => kf.setKey(-1, 0, 0)).not.toThrow();
                expect(() => kf.setKey(99, 0, 0)).not.toThrow();
                expect(kf.keyCount).toBe(0);
            });
        });

        // ── clear / destroy ──────────────────────────────────────────────────
        describe('clear and destroy', () => {
            it('clear() zeroes count + cursor and is reusable', () => {
                const kf = new Keyframe(4);
                kf.addKey(0, 0);
                kf.addKey(1, 100);
                kf.eval(0.7); // advance cursor
                kf.clear();
                expect(kf.keyCount).toBe(0);
                expect(kf._cursor[0]).toBe(0);

                // Reuse the timeline with new keys
                kf.addKey(0, 0);
                kf.addKey(1, 200);
                expect(kf.eval(0.5)).toBe(100);
            });

            it('destroy() releases buffers safely', () => {
                const kf = new Keyframe(4);
                kf.addKey(0, 0);
                kf.destroy();
                expect(kf._times).toBeNull();
                expect(kf._values).toBeNull();
                expect(kf._easings).toBeNull();
                expect(kf._cursor).toBeNull();
                expect(kf._bank).toBeNull();
                expect(kf.keyCount).toBe(0);
            });
        });

        // ── getters ──────────────────────────────────────────────────────────
        describe('getters', () => {
            it('exposes maxKeys and keyCount accurately', () => {
                const kf = new Keyframe(7);
                expect(kf.maxKeys).toBe(7);
                expect(kf.keyCount).toBe(0);
                kf.addKey(0, 0);
                expect(kf.keyCount).toBe(1);
            });
        });

        // ── stable identity ──────────────────────────────────────────────────
        describe('eval identity', () => {
            it('eval is a stable arrow ref (drops directly into TweenManager slot)', () => {
                const kf = new Keyframe(4);
                const ref = kf.eval;
                kf.addKey(0, 0);
                kf.addKey(1, 100);
                // Same reference, even after mutations
                expect(kf.eval).toBe(ref);
                expect(ref(0.5)).toBe(50);
            });
        });
    });

    // ─────────────────────────────────────────────────────────────────────────
    // KeyframePool
    // ─────────────────────────────────────────────────────────────────────────
    describe('KeyframePool (SoA)', () => {

        describe('basic isolation', () => {
            it('keeps timelines independent across rows', () => {
                const pool = new KeyframePool(2, 4);
                pool.addKey(0, 0, 0);
                pool.addKey(0, 1, 100);
                pool.addKey(1, 0, 50);
                pool.addKey(1, 2, 150); // 2-second timeline

                expect(pool.eval(0, 0.5)).toBe(50);
                expect(pool.eval(1, 0.5)).toBe(75);
                expect(pool._cursors[0]).toBe(0);
                expect(pool._cursors[1]).toBe(0);
            });

            it('respects per-row stride limits', () => {
                const pool = new KeyframePool(1, 2);
                expect(pool.addKey(0, 0, 0)).toBe(0);
                expect(pool.addKey(0, 1, 100)).toBe(1);
                expect(pool.addKey(0, 2, 200)).toBe(-1);
                expect(pool.keyCount(0)).toBe(2);
            });

            it('clears one row without touching its neighbor', () => {
                const pool = new KeyframePool(2, 4);
                pool.addKey(0, 0, 0);
                pool.addKey(1, 0, 0);
                pool.clear(0);
                expect(pool.keyCount(0)).toBe(0);
                expect(pool.keyCount(1)).toBe(1);
            });

            it('clearAll() resets every row at once', () => {
                const pool = new KeyframePool(3, 2);
                pool.addKey(0, 0, 1);
                pool.addKey(1, 0, 2);
                pool.addKey(2, 0, 3);
                pool.clearAll();
                expect(pool.keyCount(0)).toBe(0);
                expect(pool.keyCount(1)).toBe(0);
                expect(pool.keyCount(2)).toBe(0);
            });
        });

        describe('validation', () => {
            it('rejects out-of-range rowIdx on every cold-path method', () => {
                const pool = new KeyframePool(2, 4);
                expect(() => pool.addKey(-1, 0, 0)).toThrow(/out of range/);
                expect(() => pool.addKey(2, 0, 0)).toThrow(/out of range/);
                expect(() => pool.setKey(2, 0, 0, 0)).toThrow(/out of range/);
                expect(() => pool.clear(5)).toThrow(/out of range/);
                expect(() => pool.keyCount(5)).toThrow(/out of range/);
            });

            it('rejects NaN/Infinity time on addKey and setKey', () => {
                const pool = new KeyframePool(1, 4);
                expect(() => pool.addKey(0, NaN, 0)).toThrow(/must be finite/);
                expect(() => pool.addKey(0, Infinity, 0)).toThrow(/must be finite/);
                expect(() => pool.setKey(0, 0, NaN, 0)).toThrow(/must be finite/);
                expect(() => pool.setKey(0, 0, Infinity, 0)).toThrow(/must be finite/);
            });

            it('rejects easeIdx >= 0 when bank is unset or too small', () => {
                const pool = new KeyframePool(1, 4);
                expect(() => pool.addKey(0, 0, 0, 0)).toThrow(/requires a bank/);
                pool.setBank([linear]);
                expect(() => pool.addKey(0, 0, 0, 5)).toThrow(/at least 6 entries/);
                expect(() => pool.addKey(0, 0, 0, 0)).not.toThrow();
            });

            it('setBank rejects non-arrays and oversized banks', () => {
                const pool = new KeyframePool(1, 4);
                expect(() => pool.setBank('nope')).toThrow(/must be an array/);
                expect(() => pool.setBank(new Array(128).fill(linear))).toThrow(/exceeds Int8 capacity/);
                expect(pool.setBank([linear])).toBe(pool);
            });
        });

        describe('eval with bank', () => {
            it('applies pool-shared easing across rows', () => {
                const pool = new KeyframePool(2, 4).setBank([quad]);
                pool.addKey(0, 0, 0, -1);
                pool.addKey(0, 1, 100, 0);
                pool.addKey(1, 0, 0, -1);
                pool.addKey(1, 1, 200, 0);

                // localT=0.5, quad(0.5)=0.25
                expect(pool.eval(0, 0.5)).toBe(25);
                expect(pool.eval(1, 0.5)).toBe(50);
            });
        });

        describe('setKey direct write', () => {
            it('writes per-row slots directly', () => {
                const pool = new KeyframePool(2, 4);
                pool.setKey(1, 0, 0.0, 0);
                pool.setKey(1, 1, 1.0, 100);
                expect(pool.keyCount(1)).toBe(2);
                expect(pool.eval(1, 0.5)).toBe(50);
                // row 0 untouched
                expect(pool.keyCount(0)).toBe(0);
            });
        });

        describe('getters', () => {
            it('exposes capacity and stride', () => {
                const pool = new KeyframePool(7, 3);
                expect(pool.capacity).toBe(7);
                expect(pool.stride).toBe(3);
            });
        });

        describe('destroy', () => {
            it('releases buffers safely', () => {
                const pool = new KeyframePool(2, 4);
                pool.addKey(0, 0, 0);
                pool.destroy();
                expect(pool._times).toBeNull();
                expect(pool._values).toBeNull();
                expect(pool._easings).toBeNull();
                expect(pool._cursors).toBeNull();
                expect(pool._counts).toBeNull();
                expect(pool._bank).toBeNull();
            });
        });
    });
});
