# ייבוא PDF ברקע — צד האפליקציה

* `src/pdfExtract.js` — קורא ה-PDF (טקסט / קומיקס + OCR) כמודול אחד שמקבל `platform` (pdf.js, קנבס, Tesseract).
  רץ גם בדפדפן (`pdfExtractPlatform()` ב-`app.jsx`) וגם בשרת (מועתק ל-`generation/pdfExtract.js` ב-backend דרך esbuild).
* `importPdfStory` / `importComicPdfStory`: קודם מנסים את השרת (`startPdfImportViaBackend`: העלאה → משימה → כרטיס התקדמות).
  אם אין שרת / ההעלאה נכשלה — קוראים את הקובץ במכשיר כמו קודם. עם `pre = { ex, pdfBytes, silent }` רק בונים את הספר מקריאה שכבר בוצעה.
* משלוח התוצאה: `applyDelivered` → `applyDeliveredPdfImport` (מוריד את קובץ התוצאה + ה-PDF המקורי, `finishPdfImport`).
  כל משלוח נבנה פעם אחת בלבד (`pdfImportHandledV1`); כישלון בבנייה לא מאושר ונוסה שוב בטעינות הבאות (עד 3 פעמים).
* ספר שמגיע ברקע לא "חוטף" את המסך ולא מתחיל איור מיד — האיור הראשון מתחיל בשלב ההמשך הקיים של האפליקציה.
