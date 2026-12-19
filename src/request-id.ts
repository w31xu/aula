// Leave room for percent encoding in the HTTP request line.
export function isValidRequestId(id: string) {
  return (
    id.trim().length > 0 &&
    id.isWellFormed() &&
    !id.includes('\0') &&
    id !== '.' &&
    id !== '..' &&
    !/[\r\n]/u.test(id) &&
    Buffer.byteLength(id) <= 512
  );
}
