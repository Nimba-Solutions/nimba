/**
 * The deploy flows whose steps differ from CumulusCI's, because Nimba's deploy converts source and prepares
 * the package itself. For each step of CumulusCI's flow, this is the step of the flow in library.yml that does
 * its work. Null marks work that the deploy step does. A project that changes one of these flows keeps Nimba's
 * version of every step it leaves alone.
 */
export const standardSteps: Record<string, Record<string, string | null>> = {
  deploy_unmanaged: { 0: null, 1: '1', 2: null, 3: '3', '3.1': '2', 4: '4', 5: '5' },
  deploy_unmanaged_ee: { 0: null, 1: '1', 2: null, 3: null, 4: '2', 5: null, 6: '3' },
  deploy_packaging: { 0: null, 1: '1', 2: null, 3: null, 4: '2', 5: null, 6: '3' },
}
