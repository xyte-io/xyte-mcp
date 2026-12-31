import { z } from 'zod';
import { getEndpoint } from './catalog/catalog.js';
import type { ToolFailure } from './context.js';
import type { RequestValidation } from './http/errors.js';
import type { AnyToolDefinition } from './tools/types.js';

/** Only fields defined by a tool or the resolved endpoint are safe to name in logs. */
export interface ValidationDetails {
  validationReason?: RequestValidation['kind'] | 'wrong_type';
  validationField?: string;
  expectedType?: 'string' | 'boolean' | 'object' | 'string_array' | 'string_or_number' | 'string_or_number_or_boolean';
}

export function toolValidation(failure: ToolFailure | undefined): ValidationDetails {
  if (failure?.reason !== 'validation' || !failure.validation) return {};
  const validation = failure.validation;
  const validationReason = validation.kind;
  switch (validationReason) {
    case 'missing_parameter':
    case 'invalid_value': {
      const endpoint = failure.endpoint && getEndpoint(failure.endpoint);
      if (!endpoint || !endpoint.pathParams.includes(validation.pathParameter)) return {};
      return { validationReason, validationField: 'path.' + validation.pathParameter, expectedType: 'string_or_number' };
    }
    case 'unsupported_filter': return { validationReason, validationField: 'query' };
    case 'unsupported_path': return { validationReason, validationField: 'path' };
    case 'unsupported_fields': return { validationReason, validationField: 'fields', expectedType: 'string_array' };
    case 'unsupported_body': return { validationReason, validationField: 'body' };
    case 'wrong_tool': return { validationReason, validationField: 'key' };
    default: return {};
  }
}

/** Only for SDK input rejections. Consult the registered schema instead of parsing error text. */
export function schemaValidation(tool: AnyToolDefinition, args: unknown): ValidationDetails {
  const input = (args ?? {}) as Record<string, unknown>;
  const result = z.object(tool.inputSchema).safeParse(input);
  if (result.success) return {};
  const issue = result.error.issues[0];
  if (!issue) return {};
  const [field, nested] = issue.path;
  if (typeof field !== 'string' || !Object.hasOwn(tool.inputSchema, field)) return {};
  if (field === 'fields') {
    return {
      validationReason: issue.code === 'invalid_type' ? 'wrong_type' : 'invalid_value',
      validationField: field,
      expectedType: 'string_array'
    };
  }
  if (field === 'query' || field === 'path') {
    if (nested === undefined) return { validationReason: 'wrong_type', validationField: field, expectedType: 'object' };
    const endpoint = typeof input.key === 'string' ? getEndpoint(input.key) : undefined;
    const names = field === 'query' ? endpoint?.queryParams : endpoint?.pathParams;
    const name = names?.find((parameter) => parameter === nested);
    return {
      validationReason: 'wrong_type',
      validationField: name ? field + '.' + name : field,
      expectedType: field === 'query' ? 'string_or_number_or_boolean' : 'string_or_number'
    };
  }
  return {
    validationReason: !Object.hasOwn(input, field) ? 'missing_parameter'
      : issue.code === 'invalid_value' && typeof input[field] === 'string' ? 'invalid_value' : 'wrong_type',
    validationField: field,
    expectedType: field === 'readOnly' ? 'boolean' : 'string'
  };
}
