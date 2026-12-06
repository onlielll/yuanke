export function downloadBlob(filename: string, blob: Blob) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  try {
    link.click();
  } finally {
    link.remove();
    // Safari may start reading the object URL after the click handler has finished.
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }
}
