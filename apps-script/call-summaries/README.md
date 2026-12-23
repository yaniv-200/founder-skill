# תמלול וסיכום הקלטות שיחה

Google Apps Script שקורא הקלטות מ-Drive, שולח ל-Gemini ויוצר מסמך סיכום ותמלול בעברית.

## התקנה

1. ב-[script.google.com](https://script.google.com) צרו פרויקט חדש.
2. ב-Project Settings סמנו "Show appsscript.json", והדביקו את `appsscript.json` ואת `Code.gs`.
3. ב-`CONFIG` מלאו את `SOURCE_FOLDER_ID` ו-`TARGET_FOLDER_ID`, וב-Script Properties הוסיפו `GEMINI_API_KEY` (מפתח מ-Google AI Studio).
4. הריצו `testSingleFile`, אשרו הרשאות, ובדקו את המסמך שנוצר.
5. הריצו `installTrigger`.

## שימו לב

- **כפילויות:** אם כבר קיימת אוטומציה אחרת שמסכמת את אותן הקלטות, כבו אותה לפני `installTrigger`.
- **פרטיות:** ההקלטות נשלחות ל-Gemini. בשכבה החינמית Google עשויה להשתמש בתוכן לשיפור המוצרים; עדיף מפתח עם חיוב.
- **הקלטות ארוכות:** ריצה מוגבלת ל-6 דקות. קובץ שנכשל 3 פעמים מדולג; `resetFailures` מחזיר אותו לתור.
- **מודל:** `listModels` מציג מה זמין למפתח; משנים ב-`CONFIG.MODEL`.
