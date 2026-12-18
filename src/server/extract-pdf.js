// JavaScript for macOS's osascript. PDFKit extracts the existing text layer.
ObjC.import('PDFKit');

function run(args) {
  const document = $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(args[0]));
  if (!document || document.isNil() || document.isLocked) throw new Error('Unable to open PDF');
  return JSON.stringify(ObjC.unwrap(document.string) || '');
}
