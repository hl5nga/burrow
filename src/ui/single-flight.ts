/**
 * Runs one attempt at a time. A request made while one is running is not
 * started alongside it, only remembered, so the owner can follow up.
 */
export class SingleFlight {
  private busy = false;
  private asked = false;

  /**
   * Runs `job` unless one is already running. Resolves true if, meanwhile,
   * someone else asked for another run; false otherwise (also when this call
   * itself was the one turned away).
   */
  async run(job: () => Promise<void>): Promise<boolean> {
    if (this.busy) {
      this.asked = true;
      return false;
    }
    this.busy = true;
    this.asked = false;
    try {
      await job();
    } finally {
      this.busy = false;
    }
    return this.asked;
  }
}
