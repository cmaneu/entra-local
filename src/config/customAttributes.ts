/**
 * Custom (extension) attribute data types shared by the directory file, the user-flow helpers and
 * the Graph surface. Values are `string`, `boolean` or an `int64` carried as a JS number.
 */

export const CUSTOM_ATTRIBUTE_DATA_TYPES = ['string', 'boolean', 'int64'] as const;
export type CustomAttributeDataType = (typeof CUSTOM_ATTRIBUTE_DATA_TYPES)[number];

/** Attributes every user flow can collect without a declaration. */
export const BUILT_IN_ATTRIBUTES = ['givenName', 'surname', 'displayName'] as const;
export type BuiltInAttribute = (typeof BUILT_IN_ATTRIBUTES)[number];

/** `int64` bounds as doubles: `-2^63` is exact, `2^63` is the first value that no longer fits. */
const INT64_MIN = -(2 ** 63);
const INT64_LIMIT = 2 ** 63;

/** Whether `value` is a valid value of `dataType`. `int64` must be an integer within int64 range. */
export function isValueOfType(dataType: CustomAttributeDataType, value: unknown): boolean {
  switch (dataType) {
    case 'string':
      return typeof value === 'string';
    case 'boolean':
      return typeof value === 'boolean';
    case 'int64':
      return (
        typeof value === 'number' &&
        Number.isInteger(value) &&
        value >= INT64_MIN &&
        value < INT64_LIMIT
      );
  }
}

/** The part of a directory that names custom attributes on the wire. */
export interface ExtensionNaming {
  /** Lower-cased app id that owns the custom attributes, or `null` when none is declared. */
  extensionAppId: string | null;
  customAttributes: readonly { name: string }[];
}

/** Wire name of custom attribute `name`: `extension_<extensionAppIdWithoutDashes>_<Name>`. */
export function extensionWireName(extensionAppId: string, name: string): string {
  return `extension_${extensionAppId.replaceAll('-', '').toLowerCase()}_${name}`;
}

/**
 * Reverse of the `extension_<extensionAppIdWithoutDashes>_<Name>` wire name: the declared
 * attribute's spelling (matched case-insensitively), or `undefined` for a foreign prefix or an
 * undeclared attribute.
 */
export function parseExtensionWireName(
  directory: ExtensionNaming | undefined,
  wireName: string,
): string | undefined {
  if (!directory?.extensionAppId) return undefined;
  const prefix = extensionWireName(directory.extensionAppId, '');
  if (!wireName.toLowerCase().startsWith(prefix)) return undefined;
  const name = wireName.slice(prefix.length).toLowerCase();
  return directory.customAttributes.find((c) => c.name.toLowerCase() === name)?.name;
}
