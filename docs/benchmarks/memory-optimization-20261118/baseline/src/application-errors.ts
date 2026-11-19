export class PermissionError extends Error {
  readonly category = "permission";
  readonly code = "PERMISSION_DENIED";
  readonly status = 403;
}
export class ConflictError extends Error {
  readonly category = "validation";
  readonly code = "VERSION_CONFLICT";
  readonly status = 409;
}
export class ValidationError extends Error {
  readonly category = "validation";
  readonly code = "INVALID_ARGUMENT";
  readonly status = 400;
}
