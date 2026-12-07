/**
 * Host half of the notes bundle.
 *
 * The bundle patch inserts this package as a Host plugin row, so the module
 * needs an `apply` export even though all rendering and storage happen in the
 * browser. The notes live in the Client's localStorage; no Host service, tool,
 * or model request is involved.
 */
export function apply() {}
