/** At most maxRequests of request weight per sliding window of windowMs; waitForSlot waits until `weight` fits. */
export class SlidingWindowRateLimiter {
  constructor({ maxRequests, windowMs }) {
    this.maxRequests = maxRequests;
    this.windowMs = windowMs;
    this.requests = [];
  }

  async waitForSlot(weight = 1) {
    for (;;) {
      const now = Date.now();
      this.requests = this.requests.filter(r => now - r.timestamp < this.windowMs);
      if (this.requests.reduce((sum, r) => sum + r.weight, 0) + weight <= this.maxRequests) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    this.requests.push({ timestamp: Date.now(), weight });
  }
}
