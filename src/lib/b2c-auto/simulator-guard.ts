/** Rules for the Instagram SIMULATOR, so test messages can never contaminate a real organisation's CRM.
 *  1. It is refused in production (NODE_ENV=production). It exists for local and development projects only.
 *  2. The simulated customer must use an obviously fake handle (contains "test", e.g. @asha.test), so a real customer's handle can never be matched and picked up.
 *  3. Everything it writes is visibly marked: the customer name starts "TEST · ", the enquiry subject and the message start "[SIMULATED] ".
 *  The environment is passed in: only a few modules may read it. */
export const SIM_PREFIX = "[SIMULATED] ";
export const SIM_CUSTOMER_PREFIX = "TEST · ";

export class SimulatorRefused extends Error {
  constructor() { super("The Instagram simulator is not available in production."); this.name = "SimulatorRefused"; }
}
export function simulatorAllowed(env: Record<string, string | undefined>): boolean { return env.NODE_ENV !== "production"; }
export function assertSimulatorAllowed(env: Record<string, string | undefined>): void { if (!simulatorAllowed(env)) throw new SimulatorRefused(); }

/** A handle that is clearly a test account: "test" as a whole part of the name (asha.test, test_buyer, test1.demo). */
export const isTestHandle = (handle: string): boolean => /(^|[._@])test(\d*)($|[._])/i.test(handle);

export const markSimulatedCustomer = (name: string): string => (name.startsWith(SIM_CUSTOMER_PREFIX) ? name : `${SIM_CUSTOMER_PREFIX}${name}`).slice(0, 100);
export const markSimulatedMessage = (text: string): string => (text.startsWith(SIM_PREFIX) ? text : `${SIM_PREFIX}${text}`);
