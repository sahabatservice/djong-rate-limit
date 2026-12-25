/**
 * Storage contract for rate limiter backends (in-memory, Redis, SQLite, etc.).
 *
 * @typedef {object} RateLimitStore
 * @property {(key: string) => Promise<any> | any} get Retrieve stored state for a key, or `undefined` if missing/expired.
 * @property {(key: string, value: any, ttlMs: number) => Promise<void> | void} set Persist state for a key with a TTL in milliseconds.
 * @property {(key: string) => Promise<boolean> | boolean} delete Remove state for a key.
 * @property {() => Promise<void> | void} [clear] Remove all stored entries.
 * @property {() => Promise<number> | number} [prune] Remove expired entries and return the count removed.
 * @property {number} [size] Number of currently stored entries.
 */

/**
 * Options for configuring {@link MemoryStore}.
 *
 * @typedef {object} MemoryStoreOptions
 * @property {number} [maxKeys=10000] Maximum number of distinct keys retained in memory before evicting oldest entries.
 * @property {() => number} [now=Date.now] Clock function returning current Unix timestamp in milliseconds.
 */

/**
 * Bounded in-memory key-value store with TTL expiration and oldest-entry eviction
 * to protect against memory-exhaustion DoS attacks from unbounded key cardinality.
 */
export class MemoryStore {
  /** @type {Map<string, { value: any, expiresAt: number }>} */
  #entries = new Map();

  /** @type {number} */
  #maxKeys;

  /** @type {() => number} */
  #now;

  /**
   * Create a bounded in-memory rate-limit store.
   *
   * @param {MemoryStoreOptions} [options] Store configuration.
   */
  constructor(options = {}) {
    const { maxKeys = 10_000, now = Date.now } = options;

    if (!Number.isInteger(maxKeys) || maxKeys < 1) {
      throw new RangeError('maxKeys must be a positive integer.');
    }
    if (typeof now !== 'function') {
      throw new TypeError('now must be a function returning a timestamp in milliseconds.');
    }

    this.#maxKeys = maxKeys;
    this.#now = now;
  }

  /**
   * Current number of stored entries (including not-yet-pruned expired entries).
   *
   * @returns {number}
   */
  get size() {
    return this.#entries.size;
  }

  /**
   * Maximum number of keys permitted in the store.
   *
   * @returns {number}
   */
  get maxKeys() {
    return this.#maxKeys;
  }

  /**
   * Retrieve the stored value for a key if it exists and has not expired.
   *
   * @param {string} key Lookup key.
   * @returns {Promise<any>} Stored value or `undefined`.
   */
  async get(key) {
    const entry = this.#entries.get(key);
    if (!entry) {
      return undefined;
    }

    if (entry.expiresAt <= this.#now()) {
      this.#entries.delete(key);
      return undefined;
    }

    return entry.value;
  }

  /**
   * Store a value under `key` with a relative TTL in milliseconds.
   * Evicts expired entries first, then oldest entries if `maxKeys` is reached.
   *
   * @param {string} key Storage key.
   * @param {any} value Value to persist.
   * @param {number} ttlMs Time-to-live in milliseconds.
   * @returns {Promise<void>}
   */
  async set(key, value, ttlMs) {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      this.#entries.delete(key);
      return;
    }

    const now = this.#now();
    const expiresAt = now + ttlMs;

    if (this.#entries.has(key)) {
      // Re-insert to update recency order in Map.
      this.#entries.delete(key);
    } else if (this.#entries.size >= this.#maxKeys) {
      this.#pruneSync(now);

      while (this.#entries.size >= this.#maxKeys) {
        const oldestKey = this.#entries.keys().next().value;
        if (oldestKey === undefined) {
          break;
        }
        this.#entries.delete(oldestKey);
      }
    }

    this.#entries.set(key, { value, expiresAt });
  }

  /**
   * Delete a single key from the store.
   *
   * @param {string} key Key to remove.
   * @returns {Promise<boolean>} `true` if the key existed and was removed.
   */
  async delete(key) {
    return this.#entries.delete(key);
  }

  /**
   * Remove all entries from the store.
   *
   * @returns {Promise<void>}
   */
  async clear() {
    this.#entries.clear();
  }

  /**
   * Remove all expired entries from the store.
   *
   * @returns {Promise<number>} Number of expired entries removed.
   */
  async prune() {
    return this.#pruneSync(this.#now());
  }

  /**
   * Synchronous helper that removes all entries expired at or before `now`.
   *
   * @param {number} now Current timestamp in milliseconds.
   * @returns {number} Number of removed entries.
   */
  #pruneSync(now) {
    let removed = 0;
    for (const [key, entry] of this.#entries) {
      if (entry.expiresAt <= now) {
        this.#entries.delete(key);
        removed += 1;
      }
    }
    return removed;
  }
}
