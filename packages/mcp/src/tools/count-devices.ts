import { z } from 'zod';
import { apiReadTool } from './api-call.js';
import { defineTool, errorResult, textResult } from './types.js';

const key = 'organization.getOrganizationInfo';
const deviceCount = z.number().int().nonnegative();
const organizationInfo = z.object({ statistics: z.object({ devices: deviceCount }) });

export const countDevicesTool = defineTool({
  name: 'xyte_count_devices',
  title: 'Count devices in my Xyte organization',
  description:
    'With organization access use this directly for “How many devices do I have?” or the total device count in the connected ' +
    'Xyte organization. Takes no arguments. Each merged group counts once. For filtered lists use xyte_api_read.',
  inputSchema: {},
  outputSchema: { deviceCount },
  annotations: () => ({
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true
  }),
  handler: async (_, context) => {
    // Keep the same credential, policy, deadline and failure handling as a direct read.
    const result = await apiReadTool.handler({ key }, context);
    if (result.isError) return result;

    // Organization info also contains contacts and unrelated statistics. Only return the count.
    const info = organizationInfo.safeParse(result.structuredContent?.data);
    if (!info.success) {
      context.recordToolFailure?.({ reason: 'exception', errorCode: 'unexpected_response', endpoint: key });
      return errorResult('Xyte did not return a valid device count for this organization.');
    }
    const total = info.data.statistics.devices;
    return textResult(`Total devices: ${total}`, { deviceCount: total });
  }
});
