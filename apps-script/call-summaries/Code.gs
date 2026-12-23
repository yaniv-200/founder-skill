/**
 * תמלול וסיכום אוטומטי של הקלטות שיחה (Samsung → Google Drive → Gemini → Google Docs).
 */

const CONFIG = {
  // עדיף לשמור ב-Project Settings → Script Properties בשם GEMINI_API_KEY.
  GEMINI_API_KEY: '',
  MODEL: 'gemini-3.8-flash', // להחלפה: הריצו listModels() ובחרו מזהה מהרשימה
  SOURCE_FOLDER_ID: 'YOUR_SOURCE_FOLDER_ID',
  TARGET_FOLDER_ID: 'YOUR_TARGET_FOLDER_ID',
  CUTOFF_DATE: '2026-12-05', // הקלטות ישנות יותר לא יעובדו
  MAX_FILES_PER_RUN: 1,
  MAX_EXECUTION_TIME_MS: 270000,
  MAX_ATTEMPTS: 3, // אחרי מספר כישלונות כזה הקובץ מדולג (ראו resetFailures)
  MAX_FILE_BYTES: 200 * 1024 * 1024,
  TRIGGER_MINUTES: 10
};

const API_BASE = 'https://generativelanguage.googleapis.com';
const CHUNK_BYTES = 8 * 1024 * 1024;
const AUDIO_MIME = { m4a: 'audio/m4a', mp4: 'audio/mp4', mp3: 'audio/mp3' };

/* ---------- נקודות כניסה ---------- */

/** הפונקציה שהטריגר מפעיל. */
function processRecordings() {
  const startedAt = Date.now();
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) {
    log_('ריצה אחרת פעילה, יוצא.');
    return;
  }
  try {
    const apiKey = getApiKey_();
    const targetFolder = DriveApp.getFolderById(CONFIG.TARGET_FOLDER_ID);
    const pending = listPending_(targetFolder);
    log_('ממתינים לעיבוד: ' + pending.length);

    let attempted = 0;
    for (let i = 0; i < pending.length && attempted < CONFIG.MAX_FILES_PER_RUN; i++) {
      if (Date.now() - startedAt > CONFIG.MAX_EXECUTION_TIME_MS) {
        log_('נגמר תקציב הזמן, ממשיכים בריצה הבאה.');
        break;
      }
      attempted++;
      processOne_(pending[i], apiKey, startedAt);
    }
  } finally {
    lock.releaseLock();
  }
}

/** בדיקה ידנית: מעבד את ההקלטה החדשה ביותר שעוד לא עובדה ויוצר מסמך אמיתי. */
function testSingleFile() {
  const apiKey = getApiKey_();
  const pending = listPending_(DriveApp.getFolderById(CONFIG.TARGET_FOLDER_ID));
  if (!pending.length) {
    log_('אין הקלטות לעיבוד.');
    return;
  }
  const item = pending[pending.length - 1];
  log_('בודק: ' + item.name + ' | ' + formatSize_(item.file.getSize()) +
       ' | MIME ב-Drive: ' + item.file.getMimeType() + ' → נשלח כ-' + item.mimeType);
  processOne_(item, apiKey, Date.now());
}

/** התקנת טריגר מחזורי (להריץ פעם אחת). */
function installTrigger() {
  ScriptApp.getProjectTriggers()
    .filter(function (t) { return t.getHandlerFunction() === 'processRecordings'; })
    .forEach(function (t) { ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('processRecordings').timeBased().everyMinutes(CONFIG.TRIGGER_MINUTES).create();
  log_('הותקן טריגר כל ' + CONFIG.TRIGGER_MINUTES + ' דקות.');
}

/** מדפיס את המודלים שזמינים למפתח שלך. */
function listModels() {
  const res = fetchJson_(API_BASE + '/v1beta/models?pageSize=200&key=' + getApiKey_(), {}, 'listModels');
  (res.models || [])
    .filter(function (m) { return (m.supportedGenerationMethods || []).indexOf('generateContent') !== -1; })
    .forEach(function (m) { log_(m.name.replace('models/', '')); });
}

/** מאפס מוני כישלונות, כדי לנסות שוב קבצים שדולגו. */
function resetFailures() {
  const props = PropertiesService.getScriptProperties();
  Object.keys(props.getProperties())
    .filter(function (k) { return k.indexOf('ATTEMPTS_') === 0; })
    .forEach(function (k) { props.deleteProperty(k); });
}

/* ---------- בחירת קבצים ---------- */

/** הקלטות שממתינות לעיבוד, מהישנה לחדשה. */
function listPending_(targetFolder) {
  const cutoff = Utilities.parseDate(CONFIG.CUTOFF_DATE, Session.getScriptTimeZone(), 'yyyy-MM-dd');
  const index = buildTargetIndex_(targetFolder);
  const props = PropertiesService.getScriptProperties();
  const files = DriveApp.getFolderById(CONFIG.SOURCE_FOLDER_ID).getFiles();
  const pending = [];

  while (files.hasNext()) {
    const file = files.next();
    const info = describeRecording_(file);
    if (!info || info.date < cutoff || isAlreadyProcessed_(file, targetFolder, index)) continue;
    if (file.getSize() === 0 || file.getSize() > CONFIG.MAX_FILE_BYTES) {
      log_('מדלג (ריק או גדול מדי): ' + info.name + ' ' + formatSize_(file.getSize()));
      continue;
    }
    if (Number(props.getProperty('ATTEMPTS_' + file.getId()) || 0) >= CONFIG.MAX_ATTEMPTS) {
      log_('מדלג אחרי ' + CONFIG.MAX_ATTEMPTS + ' כישלונות: ' + info.name);
      continue;
    }
    pending.push(info);
  }
  return pending.sort(function (a, b) { return a.date - b.date; });
}

/** מחלץ איש קשר ותאריך משם קובץ של Samsung. מחזיר null אם זה לא קובץ שמע. */
function describeRecording_(file) {
  const name = cleanName_(file.getName());
  const match = name.match(/^(.*)\.(m4a|mp4|mp3)$/i);
  if (!match) return null;

  const base = match[1].trim();
  const stamp = base.match(/^(.*?)[ _]*(\d{6})_(\d{6})/);
  let date = file.getDateCreated(); // גיבוי: מועד הסנכרון ל-Drive
  let contact = base;
  if (stamp) {
    date = Utilities.parseDate(stamp[2] + stamp[3], Session.getScriptTimeZone(), 'yyMMddHHmmss');
    contact = stamp[1];
  }
  contact = contact.replace(/^(call recording|call|הקלטת שיחה)\s*/i, '').trim();
  if (!contact || /^voice$/i.test(contact)) contact = 'הקלטה קולית';

  return {
    file: file,
    name: name,
    base: base,
    contact: contact,
    date: date,
    mimeType: AUDIO_MIME[match[2].toLowerCase()] // לפי סיומת: Drive מסמן חלק מקבצי m4a כ-video/3gpp
  };
}

/** סורק את תיקיית היעד פעם אחת. */
function buildTargetIndex_(targetFolder) {
  const files = targetFolder.getFilesByType(MimeType.GOOGLE_DOCS);
  const index = [];
  while (files.hasNext()) {
    const doc = files.next();
    index.push({ title: cleanName_(doc.getName()), description: doc.getDescription() || '' });
  }
  return index;
}

/**
 * עובד אם קיים מסמך שהסקריפט יצר לקובץ הזה (מזהה בתיאור),
 * או מסמך ששם ההקלטה מופיע בכותרתו (כולל מסמכים שנוצרו בדרך אחרת).
 */
function isAlreadyProcessed_(file, targetFolder, index) {
  const info = describeRecording_(file);
  const marker = 'sourceId:' + file.getId();
  return (index || buildTargetIndex_(targetFolder)).some(function (doc) {
    return doc.description.indexOf(marker) !== -1 || doc.title.indexOf(info.base) !== -1;
  });
}

/* ---------- עיבוד ---------- */

function processOne_(item, apiKey, startedAt) {
  const props = PropertiesService.getScriptProperties();
  const attemptsKey = 'ATTEMPTS_' + item.file.getId();
  const previous = Number(props.getProperty(attemptsKey) || 0);
  // נספר מראש, כדי שגם ריצה שנקטעה במגבלת 6 הדקות תיחשב ולא תחסום את התור.
  props.setProperty(attemptsKey, String(previous + 1));

  let uploaded = null;
  try {
    log_('מעבד: ' + item.name);
    uploaded = uploadToGeminiFiles_(item.file, apiKey, item.mimeType, startedAt);
    const result = generateSummaryAndTranscript_(uploaded.uri, item.mimeType, apiKey);
    const url = createGoogleDoc_(item, result);
    props.deleteProperty(attemptsKey);
    log_('נוצר מסמך: ' + url);
  } catch (e) {
    if (e.transient) props.setProperty(attemptsKey, String(previous)); // עומס/מכסה: לא אשמת הקובץ
    log_('שגיאה ב-' + item.name + ': ' + (e.stack || e.message));
  } finally {
    if (uploaded) deleteGeminiFile_(uploaded.name, apiKey);
  }
}

/* ---------- Gemini Files API ---------- */

/**
 * העלאה resumable במקטעים. כל מקטע נקרא מ-Drive בנפרד, ולכן אין תלות
 * במגבלת 50MB של getBlob/UrlFetch. אסור להגדיר Content-Length ידנית.
 */
function uploadToGeminiFiles_(file, apiKey, mimeType, startedAt) {
  const size = file.getSize();
  const start = fetch_(API_BASE + '/upload/v1beta/files?key=' + apiKey, {
    method: 'post',
    contentType: 'application/json',
    headers: {
      'X-Goog-Upload-Protocol': 'resumable',
      'X-Goog-Upload-Command': 'start',
      'X-Goog-Upload-Header-Content-Length': String(size),
      'X-Goog-Upload-Header-Content-Type': mimeType
    },
    payload: JSON.stringify({ file: { display_name: file.getName() } })
  }, 'פתיחת העלאה');

  const uploadUrl = getHeader_(start, 'x-goog-upload-url');
  if (!uploadUrl) throw new Error('Gemini לא החזיר כתובת העלאה');

  let response;
  for (let offset = 0; offset < size; offset += CHUNK_BYTES) {
    const end = Math.min(offset + CHUNK_BYTES, size);
    response = fetch_(uploadUrl, {
      method: 'post',
      contentType: mimeType,
      headers: {
        'X-Goog-Upload-Offset': String(offset),
        'X-Goog-Upload-Command': end === size ? 'upload, finalize' : 'upload'
      },
      payload: readDriveChunk_(file.getId(), offset, end)
    }, 'העלאת מקטע');
  }

  let info = JSON.parse(response.getContentText()).file;
  try {
    const deadline = Date.now() + 60000;
    while (info.state !== 'ACTIVE') {
      if (info.state === 'FAILED') throw new Error('Gemini לא הצליח לעבד את קובץ השמע');
      if (Date.now() > deadline || Date.now() - startedAt > CONFIG.MAX_EXECUTION_TIME_MS) {
        throw transientError_('הקובץ לא עבר ל-ACTIVE בזמן');
      }
      Utilities.sleep(3000);
      info = fetchJson_(API_BASE + '/v1beta/' + info.name + '?key=' + apiKey, {}, 'בדיקת מצב');
    }
  } catch (e) {
    deleteGeminiFile_(info.name, apiKey);
    throw e;
  }
  return info;
}

function readDriveChunk_(fileId, start, end) {
  return fetch_('https://www.googleapis.com/drive/v3/files/' + fileId + '?alt=media&supportsAllDrives=true', {
    headers: {
      Authorization: 'Bearer ' + ScriptApp.getOAuthToken(),
      Range: 'bytes=' + start + '-' + (end - 1)
    }
  }, 'קריאה מ-Drive').getContent();
}

function deleteGeminiFile_(name, apiKey) {
  try {
    fetch_(API_BASE + '/v1beta/' + name + '?key=' + apiKey, { method: 'delete' }, 'מחיקת קובץ');
  } catch (e) {
    log_('לא נמחק מ-Gemini (יימחק אוטומטית): ' + e.message);
  }
}

/* ---------- הפקת תמלול וסיכום ---------- */

function generateSummaryAndTranscript_(fileUri, mimeType, apiKey) {
  const strings = { type: 'ARRAY', items: { type: 'STRING' } };
  const schema = {
    type: 'OBJECT',
    properties: {
      topic: { type: 'STRING' },
      summary: strings,
      decisionsAndTasks: strings,
      keyPoints: strings,
      transcript: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: { speaker: { type: 'STRING' }, text: { type: 'STRING' } },
          required: ['speaker', 'text']
        }
      }
    },
    required: ['topic', 'summary', 'decisionsAndTasks', 'keyPoints', 'transcript']
  };

  const prompt = [
    'לפניך הקלטה של שיחה. כתוב בעברית, בטקסט רגיל בלי Markdown.',
    'topic: נושא השיחה במשפט אחד.',
    'summary: תקציר מנהלים, 1 עד 3 פסקאות.',
    'decisionsAndTasks: החלטות ומשימות לביצוע, עם אחראי ומועד רק אם נאמרו. אם אין, רשימה ריקה.',
    'keyPoints: הנקודות העיקריות שנדונו.',
    'transcript: תמלול מלא מילה במילה, בשפה שבה נאמר, לפי דוברים ("דובר 1", "דובר 2" וכן הלאה). אל תקצר ואל תסכם.',
    'אל תמציא. קטע שאינו ברור סמן [לא ברור].'
  ].join('\n');

  const data = fetchJson_(API_BASE + '/v1beta/models/' + CONFIG.MODEL + ':generateContent?key=' + apiKey, {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify({
      contents: [{ parts: [{ fileData: { mimeType: mimeType, fileUri: fileUri } }, { text: prompt }] }],
      generationConfig: {
        responseMimeType: 'application/json',
        responseSchema: schema,
        maxOutputTokens: 65536
      }
    })
  }, 'generateContent');

  const candidate = (data.candidates || [])[0];
  if (!candidate || !candidate.content) {
    throw new Error('אין תשובה מהמודל: ' + JSON.stringify(data.promptFeedback || data).slice(0, 500));
  }
  if (candidate.finishReason !== 'STOP') {
    throw new Error('התשובה לא הושלמה (finishReason=' + candidate.finishReason + ')');
  }
  const text = candidate.content.parts
    .filter(function (p) { return !p.thought; })
    .map(function (p) { return p.text || ''; })
    .join('');
  return JSON.parse(text);
}

/* ---------- יצירת המסמך ---------- */

function createGoogleDoc_(recording, ai) {
  const tz = Session.getScriptTimeZone();
  const when = Utilities.formatDate(recording.date, tz, 'dd/MM/yyyy HH:mm');
  const title = 'סיכום שיחה - ' + recording.contact + ' - ' + when;
  const H = DocumentApp.ParagraphHeading;

  // שם זמני: מסמך חלקי לא ייחשב "כבר עובד".
  const doc = DocumentApp.create('בעיבוד - ' + recording.file.getId());
  const docFile = DriveApp.getFileById(doc.getId());
  try {
    const body = doc.getBody();
    const add = function (text, heading) {
      rtl_(body.appendParagraph(String(text))).setHeading(heading || H.NORMAL);
    };
    const bullets = function (items) {
      if (!items || !items.length) return add('לא זוהו.');
      items.forEach(function (item) {
        rtl_(body.appendListItem(String(item))).setGlyphType(DocumentApp.GlyphType.BULLET);
      });
    };

    add(title, H.TITLE);
    add('תאריך ושעה: ' + when);
    add('שם הקובץ: ' + recording.name);
    add('מזהה מקור: ' + recording.file.getId());
    add('גודל: ' + formatSize_(recording.file.getSize()));

    add('תקציר מנהלים ונושא השיחה', H.HEADING1);
    add(ai.topic, H.HEADING2);
    (ai.summary || []).forEach(function (p) { add(p); });

    add('החלטות ומשימות לביצוע', H.HEADING1);
    bullets(ai.decisionsAndTasks);

    add('נקודות עיקריות שנדונו', H.HEADING1);
    bullets(ai.keyPoints);

    add('תמלול מלא', H.HEADING1);
    (ai.transcript || []).forEach(function (line) { add(line.speaker + ': ' + line.text); });

    // מסמך חדש מתחיל בפסקה ריקה.
    if (body.getNumChildren() > 1) body.removeChild(body.getChild(0));
    doc.saveAndClose();

    docFile.setDescription('sourceId:' + recording.file.getId());
    docFile.setName(title);
    docFile.moveTo(DriveApp.getFolderById(CONFIG.TARGET_FOLDER_ID));
    return docFile.getUrl();
  } catch (e) {
    docFile.setTrashed(true);
    throw e;
  }
}

function rtl_(element) {
  return element.setLeftToRight(false);
}

/* ---------- עזרים ---------- */

function getApiKey_() {
  const key = PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY') || CONFIG.GEMINI_API_KEY;
  if (!key) throw new Error('חסר GEMINI_API_KEY ב-Script Properties');
  return key;
}

/** UrlFetch עם שגיאות קריאות, בלי לחשוף את המפתח. */
function fetch_(url, options, label) {
  let response;
  try {
    response = UrlFetchApp.fetch(url, Object.assign({ muteHttpExceptions: true }, options));
  } catch (e) {
    throw transientError_(label + ': ' + redact_(e.message));
  }
  const code = response.getResponseCode();
  if (code < 200 || code >= 300) {
    const message = label + ' נכשל (' + code + '): ' + redact_(response.getContentText()).slice(0, 500);
    if (code === 429 || code >= 500) throw transientError_(message);
    throw new Error(message);
  }
  return response;
}

function fetchJson_(url, options, label) {
  return JSON.parse(fetch_(url, options, label).getContentText());
}

function transientError_(message) {
  const error = new Error(message);
  error.transient = true;
  return error;
}

function getHeader_(response, name) {
  const headers = response.getHeaders();
  const found = Object.keys(headers).filter(function (k) { return k.toLowerCase() === name; })[0];
  return found ? headers[found] : null;
}

function redact_(text) {
  return String(text).replace(/key=[^&\s"']+/g, 'key=***');
}

/** מסיר תווי כיווניות נסתרים ש-Samsung מוסיפה סביב שמות אנשי קשר. */
function cleanName_(name) {
  return String(name).replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069]/g, '').replace(/\s+/g, ' ').trim();
}

function formatSize_(bytes) {
  return (bytes / 1024 / 1024).toFixed(1) + 'MB';
}

function log_(message) {
  Logger.log(redact_(message));
}
