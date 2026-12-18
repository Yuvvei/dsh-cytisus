export const PROJECT_FORMAT = 'cytisus-project';

// Earlier releases used producer-specific labels. The server validates the
// complete schema, text hashes and references; a label is not authentication.
export function isProjectEnvelope(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value)
    && typeof value.format === 'string' && /^[a-z][a-z0-9-]{0,79}$/.test(value.format)
    && [1, 2, 3, 4, 5, 6, 7].includes(value.schemaVersion)
    && value.project && typeof value.project === 'object' && !Array.isArray(value.project)
    && ['documents', 'codes', 'codings', 'suggestions'].every(key => Array.isArray(value[key])));
}
