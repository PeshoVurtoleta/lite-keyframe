/**
 * @zakkster/lite-keyframe — Multi-Segment Easing Curves
 *
 * A keyframe timeline is a "supercharged easing function": it accepts
 * normalized time t ∈ [0,1] and returns an interpolated value, traversing
 * an arbitrary sequence of (time, value) keys with per-segment easing.
 *
 * Drops directly into @zakkster/lite-tween via duck-typed (t) => number:
 *
 *   const tl = new Keyframe(8);
 *   tl.setBank([linear, easeOutBounce, easeInQuad]);
 *   tl.addKey(0,    0,  -1);   // -1 = linear, ignored on first key
 *   tl.addKey(0.3,  100, 1);   // easeOutBounce into here
 *   tl.addKey(1,    50,  2);   // easeInQuad from prev to here
 *
 *   mgr.to(player, 'x', 1, 5.0, { ease: tl.eval });
 *
 * For mass animation (particles, grids), use KeyframePool.
 *
 * Time/value invariants:
 * - times[] MUST be monotonically non-decreasing.
 * - First key's easing index is unused (no segment ends there).
 * - easings[i] = the ease driving interpolation INTO key i (from key i-1).
 *
 * Easing bank:
 * - Array of (t) => number functions. Indices stored in Int8Array (max 127 curves).
 * - Use -1 for linear (skips the function call entirely).
 * - Compatible with raw lite-ease functions AND lite-ease-lut closures.
 *
 * Zero-GC contract:
 * - All hot-path data lives in typed arrays.
 * - eval() is a pre-bound arrow, stable identity for TweenManager._ease[] slot.
 * - No closures, no array literals, no object literals in update path.
 */

// ── Internal: stateless cold-path scans ──

/**
 * Linear scan over a sorted time array. Returns the segment index `c` such that
 * times[offset + c] <= t < times[offset + c + 1]. Caller guarantees t is in range.
 *
 * Faster than binary search for n ≤ ~16 due to branch predictor + cache prefetch.
 */
function linearScan(times, offset, n, t) {
    // Walk forward; n is small so no need for unrolling.
    for (let i = 0; i < n - 1; i++) {
        if (t < times[offset + i + 1]) return i;
    }
    return n - 2; // shouldn't happen due to caller's bounds clamp, but defensive
}

/**
 * Binary search. Returns segment index `c`. Faster than linear for n > ~16.
 */
function binarySearch(times, offset, n, t) {
    let lo = 0;
    let hi = n - 1;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (times[offset + mid + 1] <= t) lo = mid + 1;
        else hi = mid;
    }
    return lo;
}

// ── Internal: hot-path evaluator ──

/**
 * Core evaluator. Cursor lives in a typed Int32Array, indexed by `cursorIdx`.
 * Single-instance Keyframe passes its own length-1 _cursor array with idx=0.
 * Pool passes its shared _cursors array with idx=rowIdx.
 *
 * Why typed-array cursor (not object property): keeps the access site
 * monomorphic across both classes — `Int32Array[number]` always.
 * Mixing object-property and typed-array access at the same call site
 * triggers V8's polymorphic inline cache and drops out of the fast path.
 *
 * @param {Float32Array} times
 * @param {Float32Array} values
 * @param {Int8Array}    easings
 * @param {Function[]}   bank
 * @param {Int32Array}   cursors   Cursor storage (length-1 for Keyframe, length-N for Pool)
 * @param {number}       cursorIdx Index into cursors
 * @param {number}       offset    Start index into times/values/easings
 * @param {number}       n         Active key count
 * @param {number}       t         Normalized input ∈ [0,1]
 * @returns {number}
 */
function evalKeyframe(times, values, easings, bank, cursors, cursorIdx, offset, n, t) {
    // Empty-timeline guard: nothing to interpolate.
    if (n < 1) return 0;
    // Single-key timeline: just return the value (skips OOB read on times[offset + n - 1]
    // when n === 1, which would still work but the cursor logic is meaningless).
    if (n < 2) return values[offset];

    // 1. Boundary clamps + NaN guard.
    // `t !== t` is the canonical zero-allocation NaN test; comparisons with NaN
    // return false so without this NaN propagates through the whole evaluator.
    if (t !== t || t <= times[offset]) return values[offset];
    if (t >= times[offset + n - 1]) return values[offset + n - 1];

    let c = cursors[cursorIdx];

    // Defensive: if cursor was left at the last segment from a previous run,
    // it may now be invalid for the current `t`. Clamp into valid range.
    if (c >= n - 1) c = n - 2;
    if (c < 0) c = 0;

    let cIdx = offset + c;

    // 2. Branch-predictor-optimized hot path.
    if (t >= times[cIdx] && t < times[cIdx + 1]) {
        // Stay (90%+ of frames).
    }
    else if (t >= times[cIdx + 1] && c + 2 < n && t < times[cIdx + 2]) {
        // Advance one segment (per-keyframe-boundary case).
        c++; cIdx++;
    }
    else if (t >= times[cIdx + 2] && c + 3 < n && t < times[cIdx + 3]) {
        // Advance two — covers frame-skip / large-dt cases.
        c += 2; cIdx += 2;
    }
    else {
        // Cold path: rewind, scrub, or large jump. Pick lookup by size.
        c = (n <= 16)
            ? linearScan(times, offset, n, t)
            : binarySearch(times, offset, n, t);
        cIdx = offset + c;
    }

    // 3. Writeback cursor.
    cursors[cursorIdx] = c;

    // 4. Interpolate. easings[cIdx + 1] = ease INTO the segment's end key.
    const t0 = times[cIdx];
    const t1 = times[cIdx + 1];
    // Guard: zero-duration segment (t0 === t1) would divide by zero.
    // This should never happen if caller respects monotonic-increasing invariant,
    // but if it does, snap to the segment's start value rather than NaN.
    const dt = t1 - t0;
    const localT = dt > 0 ? (t - t0) / dt : 0;

    const easeIdx = easings[cIdx + 1];
    const easedT = easeIdx < 0 ? localT : bank[easeIdx](localT);

    return values[cIdx] + (values[cIdx + 1] - values[cIdx]) * easedT;
}

// ── Single-instance Keyframe ──

/**
 * Single keyframe timeline. Best for one-off complex sequences on individual elements.
 *
 * Usage:
 *   const tl = new Keyframe(8);
 *   tl.setBank([linear, easeOutBounce]);
 *   tl.addKey(0, 0, -1);
 *   tl.addKey(0.5, 100, 1);
 *   tl.addKey(1, 50, 0);
 *   mgr.to(obj, 'x', 1, 2.0, { ease: tl.eval });
 */
export class Keyframe {
    /**
     * @param {number} [maxKeys=16] Maximum keys this timeline can hold.
     */
    constructor(maxKeys = 16) {
        this._maxKeys = maxKeys;
        this._times   = new Float32Array(maxKeys);
        this._values  = new Float32Array(maxKeys);
        this._easings = new Int8Array(maxKeys);
        this._bank    = null;
        this._n       = 0;
        // Length-1 typed array (not a number field) so the cursor access site
        // inside evalKeyframe is monomorphic with KeyframePool's _cursors.
        this._cursor  = new Int32Array(1);

        // Pre-bind eval. Stable identity = TweenManager stores once, calls forever.
        this.eval = (t) => evalKeyframe(
            this._times, this._values, this._easings,
            this._bank, this._cursor, 0, 0, this._n, t
        );
    }

    /**
     * Set the easing bank (array of (t) => number functions).
     * Indices stored in Int8Array, so max 127 curves per bank.
     *
     * Validates loudly at setup so misconfiguration doesn't cause silent
     * garbage reads at frame 60 of production.
     *
     * @param {Function[]} bank
     */
    setBank(bank) {
        if (!Array.isArray(bank)) {
            throw new Error('Keyframe.setBank: bank must be an array of (t) => number functions');
        }
        if (bank.length > 127) {
            throw new Error(
                `Keyframe.setBank: bank length ${bank.length} exceeds Int8 capacity (127). ` +
                `Use a smaller bank or refactor to multiple timelines.`
            );
        }
        this._bank = bank;
        return this;
    }

    /**
     * Add a key, maintaining sorted-by-time invariant via insertion sort.
     * O(n) per call. For bulk loading of pre-sorted data, use setKey directly.
     *
     * Validates time is finite (NaN and Infinity break the typed array's
     * monotonic invariant and propagate through the cursor logic). Note that
     * `time` is NOT constrained to [0,1] at this layer — that constraint
     * belongs to the integration contract with `lite-tween`. Standalone
     * users may want non-normalized time; the data structure works either way.
     *
     * Also validates that the bank exists and contains an entry at `easeIdx`
     * if `easeIdx >= 0`. This catches "forgot to setBank" or "easeIdx points
     * past the bank" at insert time rather than at frame 60 of production.
     *
     * @param {number} time     Finite number; must be ≥ all prior keys for O(1) append fast path
     * @param {number} value
     * @param {number} [easeIdx=-1] Index into bank in [-1, 127], or -1 for linear
     * @returns {number} The slot index this key ended up at, or -1 if full
     */
    addKey(time, value, easeIdx = -1) {
        // Validation: catch poison data at insert time, not at eval time.
        if (time !== time || !isFinite(time)) {
            throw new Error('Keyframe.addKey: time must be finite (got NaN or Infinity)');
        }
        if (!Number.isInteger(easeIdx) || easeIdx < -1 || easeIdx > 127) {
            throw new Error(
                `Keyframe.addKey: easeIdx must be an integer in [-1, 127], got ${easeIdx}`
            );
        }
        // Catch dangling bank references at insert time. Without this, eval()
        // throws "Cannot read property of null" or returns NaN at frame 60.
        if (easeIdx >= 0 && (this._bank === null || easeIdx >= this._bank.length)) {
            throw new Error(
                `Keyframe.addKey: easeIdx ${easeIdx} requires a bank with at least ${easeIdx + 1} entries (call setBank first).`
            );
        }
        if (this._n >= this._maxKeys) return -1;

        // Find insertion slot. Walk backward for fast path (appended in order).
        let i = this._n;
        while (i > 0 && this._times[i - 1] > time) {
            this._times[i]   = this._times[i - 1];
            this._values[i]  = this._values[i - 1];
            this._easings[i] = this._easings[i - 1];
            i--;
        }
        this._times[i]   = time;
        this._values[i]  = value;
        this._easings[i] = easeIdx;
        this._n++;
        // Cursor invalidated — next eval will fall to cold path and recover.
        this._cursor[0] = 0;
        return i;
    }

    /**
     * Direct slot write. Caller owns the sorted-by-time invariant.
     * Use for bulk-loading pre-sorted data or in-place editing.
     *
     * Time is validated for finiteness (NaN/Infinity poison the typed array
     * and corrupt every subsequent eval). easeIdx is NOT validated here —
     * caller is trusted on bank references in this fast path.
     *
     * WARNING: Writing to a slot beyond _n + 1 leaves uninitialized slots in
     * between. Float32Array zero-fills, so those slots will read as time=0,
     * value=0 — likely violating the monotonic-time invariant and producing
     * garbage from eval(). Either write slots sequentially, or use addKey.
     *
     * @param {number} idx
     * @param {number} time
     * @param {number} value
     * @param {number} [easeIdx=-1]
     */
    setKey(idx, time, value, easeIdx = -1) {
        if (idx < 0 || idx >= this._maxKeys) return;
        // Time validation matches addKey: NaN/Infinity in times[] poisons every
        // eval() that follows. Cheap to check here, expensive to debug later.
        if (time !== time || !isFinite(time)) {
            throw new Error('Keyframe.setKey: time must be finite (got NaN or Infinity)');
        }
        this._times[idx]   = time;
        this._values[idx]  = value;
        this._easings[idx] = easeIdx;
        if (idx >= this._n) this._n = idx + 1;
        this._cursor[0] = 0;
    }

    /**
     * Reset key count to zero. Buffers retained for reuse.
     */
    clear() {
        this._n = 0;
        this._cursor[0] = 0;
    }

    /** Number of active keys. */
    get keyCount() { return this._n; }

    /** Maximum keys (constructor-fixed capacity). */
    get maxKeys() { return this._maxKeys; }

    /** Release typed arrays. Safe for GC. */
    destroy() {
        this._times = this._values = this._easings = null;
        this._cursor = null;
        this._bank = null;
        this._n = 0;
    }
}

// ── KeyframePool ──

/**
 * SoA pool of N independent keyframe timelines. Use for mass animation
 * (particle systems, grids, multi-element UIs) where per-instance allocation
 * matters.
 *
 * Usage:
 *   const pool = new KeyframePool(500, 4);  // 500 timelines, 4 keys each
 *   pool.setBank([linear, easeOutBounce]);
 *   pool.addKey(particleIdx, 0,   0,   -1);
 *   pool.addKey(particleIdx, 0.5, 100,  1);
 *   pool.addKey(particleIdx, 1,   50,   0);
 *
 *   const x = pool.eval(particleIdx, t);  // call from your update loop
 *
 * Memory: capacity * stride * (4 + 4 + 1) bytes for keyframe data
 *       + capacity * 4 bytes for cursors and counts each.
 * For 500 timelines × 4 keys: ~21 KB total.
 */
export class KeyframePool {
    /**
     * @param {number} capacity                 Number of independent timelines.
     * @param {number} [maxKeysPerTimeline=8]   Stride: max keys per timeline.
     */
    constructor(capacity, maxKeysPerTimeline = 8) {
        this._capacity = capacity;
        this._stride   = maxKeysPerTimeline;

        const total = capacity * maxKeysPerTimeline;
        this._times   = new Float32Array(total);
        this._values  = new Float32Array(total);
        this._easings = new Int8Array(total);
        this._cursors = new Int32Array(capacity);
        this._counts  = new Int32Array(capacity);
        this._bank    = null;
    }

    /**
     * Set the easing bank shared across all timelines in this pool.
     * Validates loudly at setup. See Keyframe.setBank for rationale.
     */
    setBank(bank) {
        if (!Array.isArray(bank)) {
            throw new Error('KeyframePool.setBank: bank must be an array of (t) => number functions');
        }
        if (bank.length > 127) {
            throw new Error(
                `KeyframePool.setBank: bank length ${bank.length} exceeds Int8 capacity (127).`
            );
        }
        this._bank = bank;
        return this;
    }

    /**
     * Add a key to timeline `rowIdx`. Maintains sorted-by-time invariant.
     *
     * Validates rowIdx is in [0, capacity), time is finite, easeIdx is in
     * Int8 range, and (if easeIdx >= 0) that the bank exists and is large
     * enough. Cold-path setup — fail loudly here so eval() can stay lean.
     *
     * @returns {number} Slot index within the timeline, or -1 if full
     */
    addKey(rowIdx, time, value, easeIdx = -1) {
        if (rowIdx < 0 || rowIdx >= this._capacity) {
            throw new Error(
                `KeyframePool.addKey: rowIdx ${rowIdx} out of range [0, ${this._capacity}).`
            );
        }
        if (time !== time || !isFinite(time)) {
            throw new Error('KeyframePool.addKey: time must be finite (got NaN or Infinity)');
        }
        if (!Number.isInteger(easeIdx) || easeIdx < -1 || easeIdx > 127) {
            throw new Error(
                `KeyframePool.addKey: easeIdx must be an integer in [-1, 127], got ${easeIdx}`
            );
        }
        if (easeIdx >= 0 && (this._bank === null || easeIdx >= this._bank.length)) {
            throw new Error(
                `KeyframePool.addKey: easeIdx ${easeIdx} requires a bank with at least ${easeIdx + 1} entries (call setBank first).`
            );
        }
        const n = this._counts[rowIdx];
        if (n >= this._stride) return -1;
        const offset = rowIdx * this._stride;

        let i = n;
        while (i > 0 && this._times[offset + i - 1] > time) {
            this._times[offset + i]   = this._times[offset + i - 1];
            this._values[offset + i]  = this._values[offset + i - 1];
            this._easings[offset + i] = this._easings[offset + i - 1];
            i--;
        }
        this._times[offset + i]   = time;
        this._values[offset + i]  = value;
        this._easings[offset + i] = easeIdx;
        this._counts[rowIdx] = n + 1;
        this._cursors[rowIdx] = 0;
        return i;
    }

    /**
     * Direct slot write. Caller maintains sorted-by-time invariant.
     *
     * WARNING: Same gap caveat as Keyframe.setKey — writing to a slot beyond
     * the current key count leaves uninitialized intermediate slots that
     * Float32Array zero-fills, violating monotonic time. Use addKey or write
     * slots sequentially.
     */
    setKey(rowIdx, slotIdx, time, value, easeIdx = -1) {
        if (rowIdx < 0 || rowIdx >= this._capacity) {
            throw new Error(
                `KeyframePool.setKey: rowIdx ${rowIdx} out of range [0, ${this._capacity}).`
            );
        }
        if (slotIdx < 0 || slotIdx >= this._stride) return;
        if (time !== time || !isFinite(time)) {
            throw new Error('KeyframePool.setKey: time must be finite (got NaN or Infinity)');
        }
        const offset = rowIdx * this._stride;
        this._times[offset + slotIdx]   = time;
        this._values[offset + slotIdx]  = value;
        this._easings[offset + slotIdx] = easeIdx;
        if (slotIdx >= this._counts[rowIdx]) this._counts[rowIdx] = slotIdx + 1;
        this._cursors[rowIdx] = 0;
    }

    /**
     * Evaluate timeline at row `rowIdx` for normalized time `t`.
     *
     * Hot-path safe: zero allocations, cursor tracked in pool's Int32Array.
     * Deliberately does NOT bounds-check `rowIdx` — keeping eval lean is the
     * priority. Cold-path methods (addKey, setKey, clear, keyCount) do.
     */
    eval(rowIdx, t) {
        return evalKeyframe(
            this._times, this._values, this._easings,
            this._bank, this._cursors, rowIdx,
            rowIdx * this._stride, this._counts[rowIdx], t
        );
    }

    /**
     * Reset a single timeline (clear keys, zero cursor).
     */
    clear(rowIdx) {
        if (rowIdx < 0 || rowIdx >= this._capacity) {
            throw new Error(
                `KeyframePool.clear: rowIdx ${rowIdx} out of range [0, ${this._capacity}).`
            );
        }
        this._counts[rowIdx] = 0;
        this._cursors[rowIdx] = 0;
    }

    /**
     * Reset all timelines.
     */
    clearAll() {
        this._counts.fill(0);
        this._cursors.fill(0);
    }

    /** Active key count for a timeline. */
    keyCount(rowIdx) {
        if (rowIdx < 0 || rowIdx >= this._capacity) {
            throw new Error(
                `KeyframePool.keyCount: rowIdx ${rowIdx} out of range [0, ${this._capacity}).`
            );
        }
        return this._counts[rowIdx];
    }

    /** Number of timelines this pool can hold. */
    get capacity() { return this._capacity; }

    /** Maximum keys per timeline. */
    get stride() { return this._stride; }

    /** Release all typed arrays. Safe for GC. */
    destroy() {
        this._times = this._values = this._easings = null;
        this._cursors = this._counts = null;
        this._bank = null;
    }
}

export default Keyframe;