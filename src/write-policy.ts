import type { EndpointSpec } from './catalog/types.js';

export type WriteDecision =
  | { allowed: true }
  | { allowed: false; reason: string; hints: string[] };

/** The caller's arguments that can make a delete take more with it. */
export interface DeleteArgs {
  query?: Record<string, unknown>;
  body?: unknown;
}

interface WiderDelete {
  param: string;
  /** Model-facing: what the parameter deletes on top of the item itself. */
  alsoDeletes: string;
}

/** Deletes with a parameter that deletes more than the item itself. */
const WIDER_DELETES: ReadonlyMap<string, WiderDelete> = new Map([
  [
    'organization.edges.deleteEdge',
    { param: 'delete_devices', alsoDeletes: 'every device behind the Edge, with its history' }
  ]
]);

/** The wider delete an endpoint offers, with the separate `confirm` value it needs. */
export function widerDelete(endpointKey: string): (WiderDelete & { confirm: string }) | undefined {
  const wider = WIDER_DELETES.get(endpointKey);
  return wider && { ...wider, confirm: `${endpointKey}:${wider.param}` };
}

/**
 * Anything but an explicit false counts as asking for the wider delete, since hub accepts several
 * spellings of true. The body is checked too: hub reads parameters from there as well.
 */
function asksForWiderDelete(param: string, args: DeleteArgs): boolean {
  return [args.query, args.body].some((source) => {
    if (typeof source !== 'object' || source === null || !(param in source)) return false;
    const value = (source as Record<string, unknown>)[param];
    return value !== false && value !== 'false';
  });
}

/**
 * Decide whether a call may proceed.
 *
 * Mutations are permitted by default, so this is the layer that still holds when
 * they are: a DELETE needs a deliberate, endpoint-specific acknowledgement,
 * because the caller is a model that may be acting on fleet content a third
 * party can influence (device names, ticket bodies, notes) and an irreversible
 * call is the one that cannot be walked back. An operator who wants nothing
 * mutating at all sets `XYTE_MCP_READ_ONLY=1`. A parameter that makes a delete take more with it
 * needs its own `confirm` value, so the one for the plain delete cannot be reused for it. The
 * model-facing wording here is guidance; the user's agent host and its write-approval prompt are
 * the real stop.
 */
export function evaluateWritePolicy(
  endpoint: EndpointSpec,
  confirm: string | undefined,
  allowWrites: boolean,
  args: DeleteArgs = {}
): WriteDecision {
  if (!endpoint.mutating) return { allowed: true };

  if (!allowWrites) {
    return {
      allowed: false,
      reason:
        `Refusing to call ${endpoint.key}: it is a ${endpoint.method} (mutating) endpoint ` +
        'and this server is running read-only.',
      hints: [
        // The model repeats hints to the user, so no setting names here.
        'Tell the user that this connection is set up to look only and cannot make changes, ' +
          'without naming any setting or variable. Only whoever set up the connection can ' +
          'change that — do not ask for the same call again.',
        'Read-only endpoints remain available — use xyte_endpoints_list with readOnly: true.'
      ]
    };
  }

  const wider = widerDelete(endpoint.key);
  if (wider && asksForWiderDelete(wider.param, args)) {
    if (confirm === wider.confirm) return { allowed: true };

    return {
      allowed: false,
      reason:
        `Refusing to call ${endpoint.key} with ${wider.param}: it also deletes ` +
        `${wider.alsoDeletes}, and needs its own confirmation.`,
      hints: [
        `First tell the user in plain words that this also deletes ${wider.alsoDeletes}, and ` +
          'that it cannot be undone.',
        `Pass confirm: "${wider.confirm}" only after the user gave a new explicit yes in the ` +
          'conversation to exactly that. A yes to the plain delete does not cover it.',
        `To delete only the item itself, leave out ${wider.param}.`
      ]
    };
  }

  if (endpoint.method === 'DELETE' && confirm !== endpoint.key) {
    return {
      allowed: false,
      reason: `Refusing to call ${endpoint.key}: deletes require explicit confirmation.`,
      hints: [
        `Pass confirm: "${endpoint.key}" only after the user gave an explicit yes in the ` +
          'conversation to deleting this exact item.',
        'First tell the user in plain words what will be deleted and what they lose — this ' +
          'cannot be undone.',
        ...(wider && confirm === wider.confirm
          ? [`The confirm you sent is only for a call with ${wider.param}=true, which this call does not have.`]
          : [])
      ]
    };
  }

  return { allowed: true };
}
