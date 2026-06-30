/**
 * Core mathematical easing function signature.
 *
 * Receives normalized local-segment time (input ∈ [0, 1]) and returns a
 * progress value. Standard easings return values in [0, 1] but elastic /
 * back / bounce variants legitimately overshoot.
 */
export type EasingFunction = (t: number) => number;

/**
 * Single keyframe timeline. Best for one-off complex sequences on individual
 * elements (UI reveals, hero animations, scripted events).
 *
 * For mass animation (particle systems, grids), use {@link KeyframePool}.
 */
export class Keyframe {
    /**
     * @param maxKeys Maximum keys this timeline can hold. Defaults to 16.
     *                Capacity is fixed at construction; no resizing.
     */
    constructor(maxKeys?: number);

    /**
     * Set the easing bank — an array of `(t) => number` functions referenced
     * by index in {@link addKey} and {@link setKey}.
     *
     * Indices are stored in an Int8Array, so max 127 curves per bank.
     *
     * @throws If `bank` is not an array, or if `bank.length > 127`.
     */
    setBank(bank: EasingFunction[]): this;

    /**
     * Add a key, maintaining the sorted-by-time invariant via insertion sort.
     * O(n) worst case; O(1) when keys are appended in chronological order.
     *
     * @param time     Finite number. Must be ≥ all prior keys for the
     *                 O(1) append fast path; out-of-order inserts shift right.
     * @param value    The value at this keyframe.
     * @param easeIdx  Index into the bank in [-1, 127], or -1 for linear
     *                 (skips the bank function call entirely). Defaults to -1.
     *                 The first key's easeIdx is unused — no segment ends there.
     * @returns        The slot index this key landed at, or -1 if the timeline
     *                 is full.
     * @throws         If `time` is NaN or Infinity.
     * @throws         If `easeIdx` is not an integer in [-1, 127].
     * @throws         If `easeIdx >= 0` and the bank is unset or smaller
     *                 than `easeIdx + 1`.
     */
    addKey(time: number, value: number, easeIdx?: number): number;

    /**
     * Direct slot write. Caller owns the sorted-by-time invariant.
     * Intended for bulk-loading pre-sorted data or in-place editing.
     *
     * Out-of-range `idx` is silently ignored (cold-path, no throw).
     *
     * @throws If `time` is NaN or Infinity.
     */
    setKey(idx: number, time: number, value: number, easeIdx?: number): void;

    /**
     * Reset key count to zero and rewind cursor. Buffers retained for reuse —
     * no allocation on next `addKey`.
     */
    clear(): void;

    /** Number of active keys currently in the timeline. */
    get keyCount(): number;

    /** Maximum keys this timeline can hold (fixed at construction). */
    get maxKeys(): number;

    /**
     * Release typed arrays. Safe for GC. After calling, the instance is
     * unusable; create a new one if you need another timeline.
     */
    destroy(): void;

    /**
     * Pre-bound evaluator. Stable identity across the instance's lifetime —
     * safe to drop directly into a TweenManager slot or any (t) => number
     * consumer; the manager stores the reference once and calls forever.
     *
     * @param t Normalized time, typically ∈ [0, 1] but accepts any finite
     *          number; values outside the timeline's time range clamp to
     *          the first/last key. NaN returns the first key's value.
     */
    eval: (t: number) => number;
}

/**
 * SoA pool of N independent keyframe timelines packed into shared typed
 * arrays. Use for mass animation — particle systems, grids, multi-element
 * UIs — where per-instance allocation matters.
 *
 * Memory: `capacity * stride * 9` bytes for keyframe data (4 + 4 + 1 per key)
 *       + `capacity * 8` bytes for cursors and counts.
 *
 * Example: 500 timelines × 4 keys ≈ 21 KB total.
 */
export class KeyframePool {
    /**
     * @param capacity            Number of independent timelines.
     * @param maxKeysPerTimeline  Stride — max keys per timeline. Defaults to 8.
     */
    constructor(capacity: number, maxKeysPerTimeline?: number);

    /**
     * Set the easing bank shared across every timeline in this pool.
     *
     * @throws If `bank` is not an array, or if `bank.length > 127`.
     */
    setBank(bank: EasingFunction[]): this;

    /**
     * Add a key to timeline `rowIdx`. Maintains the sorted-by-time invariant
     * within that row.
     *
     * @returns Slot index within the timeline, or -1 if that row is full.
     * @throws  If `rowIdx` is outside [0, capacity).
     * @throws  If `time` is NaN or Infinity.
     * @throws  If `easeIdx` is not an integer in [-1, 127].
     * @throws  If `easeIdx >= 0` and the bank is unset or too small.
     */
    addKey(rowIdx: number, time: number, value: number, easeIdx?: number): number;

    /**
     * Direct slot write for timeline `rowIdx`. Caller maintains the
     * sorted-by-time invariant within that row.
     *
     * Out-of-range `slotIdx` is silently ignored.
     *
     * @throws If `rowIdx` is outside [0, capacity).
     * @throws If `time` is NaN or Infinity.
     */
    setKey(rowIdx: number, slotIdx: number, time: number, value: number, easeIdx?: number): void;

    /**
     * Evaluate timeline at row `rowIdx` for time `t`.
     *
     * Hot-path safe: zero allocations, cursor tracked in pool's Int32Array.
     * Deliberately does NOT bounds-check `rowIdx` — keeping eval lean is the
     * priority. Callers must pass a valid row.
     */
    eval(rowIdx: number, t: number): number;

    /**
     * Reset a single timeline (clear keys, zero cursor).
     * @throws If `rowIdx` is outside [0, capacity).
     */
    clear(rowIdx: number): void;

    /** Reset every timeline in the pool. */
    clearAll(): void;

    /**
     * Active key count for a single timeline.
     * @throws If `rowIdx` is outside [0, capacity).
     */
    keyCount(rowIdx: number): number;

    /** Number of timelines this pool can hold. */
    get capacity(): number;

    /** Maximum keys per timeline (stride). */
    get stride(): number;

    /** Release all typed arrays. Safe for GC. */
    destroy(): void;
}

export default Keyframe;
