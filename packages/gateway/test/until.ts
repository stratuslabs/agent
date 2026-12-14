/**
 * Polls `check` until it holds, for a condition the code under test will
 * bring about. The deadline only turns a hang into a failure that names
 * what never happened; it is not a speed limit. A loaded CI runner can
 * stall for seconds: gateway tests that take 50 to 200 ms on one run have
 * taken 2.5 to 5 s on another. So it sits well past that, and a longer
 * one costs time only when a test is already failing.
 */
export const until = async (what: string, check: () => Promise<boolean> | boolean, ms = 30_000): Promise<void> => {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};
