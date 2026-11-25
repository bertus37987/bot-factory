export function expectDefined<T>(value: T, label = "value"): NonNullable<T> {
  if (value === null || value === undefined) {
    throw new Error(`expected_defined_${label}`);
  }
  return value as NonNullable<T>;
}
