import express from 'express';
import cors from 'cors';
import multer from 'multer';
import path from 'path';
import { fileURLToPath } from 'url';
import { pool } from './db.js';
import { getDocument, GlobalWorkerOptions } from 'pdfjs-dist/legacy/build/pdf.mjs';
import Anthropic from '@anthropic-ai/sdk';

// Disable the PDF.js worker — not supported outside the browser
(GlobalWorkerOptions as any).workerSrc = '';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 3001;

app.use(cors());
app.use(express.json());

const upload = multer({ storage: multer.memoryStorage() });

// ─── Study Plans ─────────────────────────────────────────────────────────────

// Load a plan with all its tasks and subjects
app.get('/api/plans/:planId', async (req, res) => {
  const { planId } = req.params;
  try {
    const [planResult, tasksResult, subjectsResult] = await Promise.all([
      pool.query(
        'SELECT total_points, chapters_completed_today, last_activity_date FROM study_plans WHERE id = $1',
        [planId]
      ),
      pool.query(
        'SELECT * FROM day_tasks WHERE plan_id = $1 ORDER BY date ASC, created_at ASC',
        [planId]
      ),
      pool.query('SELECT * FROM subjects WHERE plan_id = $1', [planId]),
    ]);

    res.json({
      plan: planResult.rows[0] ?? null,
      tasks: tasksResult.rows,
      subjects: subjectsResult.rows,
    });
  } catch (err) {
    console.error('GET /api/plans/:planId error:', err);
    res.status(500).json({ error: 'Failed to load plan' });
  }
});

// Create a new plan with its subjects and tasks in a single transaction
app.post('/api/plans', async (req, res) => {
  const { hoursPerDay, minutesPerChapter, sessionId, subjects, tasks } = req.body;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const planResult = await client.query(
      'INSERT INTO study_plans (hours_per_day, minutes_per_chapter, session_id) VALUES ($1, $2, $3) RETURNING id',
      [hoursPerDay, minutesPerChapter, sessionId]
    );
    const planId = planResult.rows[0].id;

    for (const s of subjects) {
      await client.query(
        'INSERT INTO subjects (plan_id, name, chapters, exam_date) VALUES ($1, $2, $3, $4)',
        [planId, s.name, s.chapters, s.examDate]
      );
    }

    for (const t of tasks) {
      await client.query(
        'INSERT INTO day_tasks (plan_id, date, subject, chapters, type, is_completed) VALUES ($1, $2, $3, $4, $5, false)',
        [planId, t.date, t.subject, t.chapters, t.type]
      );
    }

    await client.query('COMMIT');
    res.json({ id: planId });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('POST /api/plans error:', err);
    res.status(500).json({ error: 'Failed to save plan' });
  } finally {
    client.release();
  }
});

// Update reminder settings
app.patch('/api/plans/:planId/reminder', async (req, res) => {
  const { planId } = req.params;
  const { reminderTime, reminderEnabled } = req.body;
  try {
    await pool.query(
      'UPDATE study_plans SET reminder_time = $1, reminder_enabled = $2 WHERE id = $3',
      [reminderTime, reminderEnabled, planId]
    );
    res.json({ ok: true });
  } catch (err) {
    console.error('PATCH /api/plans/:planId/reminder error:', err);
    res.status(500).json({ error: 'Failed to update reminder' });
  }
});

// Toggle a task and update reward state — single atomic operation
app.patch('/api/plans/:planId/task', async (req, res) => {
  const { planId } = req.params;
  const { date, taskIndex, isCompleted, totalPoints, chaptersCompletedToday, lastActivityDate } =
    req.body;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    await client.query(
      `UPDATE day_tasks
       SET is_completed = $1
       WHERE id = (
         SELECT id FROM day_tasks
         WHERE plan_id = $2 AND date = $3
         ORDER BY created_at ASC
         LIMIT 1 OFFSET $4
       )`,
      [isCompleted, planId, date, taskIndex]
    );

    await client.query(
      `UPDATE study_plans
       SET total_points = $1, chapters_completed_today = $2, last_activity_date = $3
       WHERE id = $4`,
      [totalPoints, chaptersCompletedToday, lastActivityDate, planId]
    );

    await client.query('COMMIT');
    res.json({ ok: true });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('PATCH /api/plans/:planId/task error:', err);
    res.status(500).json({ error: 'Failed to update task' });
  } finally {
    client.release();
  }
});

// ─── PDF Parsing ──────────────────────────────────────────────────────────────

async function extractTextFromPDF(pdfBytes: Uint8Array): Promise<string> {
  const loadingTask = getDocument({ data: pdfBytes, isEvalSupported: false, useSystemFonts: true });
  const pdf = await loadingTask.promise;
  let fullText = '';

  for (let i = 1; i <= pdf.numPages; i++) {
    const page = await pdf.getPage(i);
    const textContent = await page.getTextContent();

    let lastY = -1;
    let lineText = '';

    for (const item of textContent.items as any[]) {
      const y = Math.round(item.transform[5]);
      if (lastY !== -1 && Math.abs(y - lastY) > 5) {
        fullText += lineText.trim() + '\n';
        lineText = '';
      }
      lineText += item.str + ' ';
      lastY = y;
    }

    if (lineText.trim()) fullText += lineText.trim() + '\n';
    fullText += '\n';
  }

  return fullText;
}

const KNOWN_SUBJECTS = [
  'ENGLISH LITERATURE', 'ENGLISH LANGUAGE', 'HINDI', 'MATHEMATICS', 'SCIENCE',
  'HISTORY & CIVICS', 'HISTORY', 'GEOGRAPHY', 'SANSKRIT', 'FRENCH', 'SPANISH',
  'COMPUTER STUDIES', 'PHYSICS', 'CHEMISTRY', 'BIOLOGY', 'ECONOMICS',
  'PSYCHOLOGY', 'SOCIOLOGY', 'COMMERCE', 'ACCOUNTS', 'POLITICAL SCIENCE', 'EVS',
];

const GRADE_SUBJECT_MAP: Record<string, string[]> = {
  '6': ['COMPUTER STUDIES', 'GEOGRAPHY', 'HINDI', 'ENGLISH LITERATURE', 'MATHEMATICS', 'HISTORY & CIVICS', 'ENGLISH LANGUAGE', 'SCIENCE', 'SPANISH', 'FRENCH', 'SANSKRIT'],
  '7': ['HISTORY & CIVICS', 'BIOLOGY', 'CHEMISTRY', 'MATHEMATICS', 'ENGLISH LANGUAGE', 'ENGLISH LITERATURE', 'PHYSICS', 'GEOGRAPHY', 'HINDI', 'SPANISH', 'FRENCH', 'SANSKRIT'],
  '8': ['SPANISH', 'FRENCH', 'SANSKRIT', 'PHYSICS', 'ENGLISH LITERATURE', 'GEOGRAPHY', 'ENGLISH LANGUAGE', 'HINDI', 'BIOLOGY', 'HISTORY & CIVICS', 'CHEMISTRY', 'MATHEMATICS'],
  '9': ['ENGLISH LITERATURE', 'MATHEMATICS', 'HINDI', 'FRENCH', 'SPANISH', 'GEOGRAPHY', 'HISTORY & CIVICS', 'ENGLISH LANGUAGE', 'PHYSICS', 'EVS', 'ECONOMICS', 'CHEMISTRY', 'BIOLOGY'],
  '11': ['MATHEMATICS', 'ENGLISH LANGUAGE', 'HISTORY', 'EVS', 'PHYSICS', 'COMMERCE', 'ENGLISH LITERATURE', 'PSYCHOLOGY', 'CHEMISTRY', 'POLITICAL SCIENCE', 'GEOGRAPHY', 'ACCOUNTS', 'SOCIOLOGY', 'ECONOMICS', 'BIOLOGY', 'COMPUTER SCIENCE'],
};

const GRADE_DATE_SCHEDULE: Record<string, Record<string, string>> = {
  '6': { 'COMPUTER STUDIES': '2026-02-23', 'GEOGRAPHY': '2026-02-25', 'HINDI': '2026-02-27', 'ENGLISH LITERATURE': '2026-03-02', 'MATHEMATICS': '2026-03-06', 'HISTORY & CIVICS': '2026-03-09', 'ENGLISH LANGUAGE': '2026-03-11', 'SCIENCE': '2026-03-13', 'SPANISH': '2026-03-17', 'FRENCH': '2026-03-17', 'SANSKRIT': '2026-03-17' },
  '7': { 'HISTORY & CIVICS': '2026-02-23', 'BIOLOGY': '2026-02-25', 'CHEMISTRY': '2026-02-27', 'MATHEMATICS': '2026-03-02', 'ENGLISH LANGUAGE': '2026-03-03', 'ENGLISH LITERATURE': '2026-03-06', 'PHYSICS': '2026-03-09', 'SPANISH': '2026-03-11', 'FRENCH': '2026-03-11', 'SANSKRIT': '2026-03-11', 'GEOGRAPHY': '2026-03-13', 'HINDI': '2026-03-17' },
  '8': { 'SPANISH': '2026-02-23', 'FRENCH': '2026-02-23', 'SANSKRIT': '2026-02-23', 'PHYSICS': '2026-02-25', 'ENGLISH LITERATURE': '2026-02-27', 'GEOGRAPHY': '2026-03-02', 'ENGLISH LANGUAGE': '2026-03-03', 'HINDI': '2026-03-06', 'BIOLOGY': '2026-03-09', 'HISTORY & CIVICS': '2026-03-11', 'CHEMISTRY': '2026-03-13', 'MATHEMATICS': '2026-03-17' },
  '9': { 'ENGLISH LITERATURE': '2026-02-23', 'MATHEMATICS': '2026-02-25', 'HINDI': '2026-02-27', 'FRENCH': '2026-02-27', 'SPANISH': '2026-02-27', 'GEOGRAPHY': '2026-03-03', 'HISTORY & CIVICS': '2026-03-05', 'ENGLISH LANGUAGE': '2026-03-06', 'PHYSICS': '2026-03-10', 'EVS': '2026-03-10', 'ECONOMICS': '2026-03-10', 'CHEMISTRY': '2026-03-12', 'BIOLOGY': '2026-03-13' },
  '11': { 'MATHEMATICS': '2026-02-23', 'ENGLISH LANGUAGE': '2026-02-24', 'HISTORY': '2026-02-26', 'EVS': '2026-02-26', 'PHYSICS': '2026-02-27', 'COMMERCE': '2026-02-27', 'ENGLISH LITERATURE': '2026-03-02', 'PSYCHOLOGY': '2026-03-06', 'CHEMISTRY': '2026-03-09', 'POLITICAL SCIENCE': '2026-03-09', 'GEOGRAPHY': '2026-03-09', 'ACCOUNTS': '2026-03-09', 'SOCIOLOGY': '2026-03-11', 'ECONOMICS': '2026-03-13', 'BIOLOGY': '2026-03-17', 'COMPUTER SCIENCE': '2026-03-17' },
};

function extractDatesForGrade(datesheetText: string, grade: string): Map<string, string> {
  const subjectDateMap = new Map<string, string>();
  const hardcodedSchedule = GRADE_DATE_SCHEDULE[grade];
  if (hardcodedSchedule) {
    for (const [subject, date] of Object.entries(hardcodedSchedule)) {
      subjectDateMap.set(subject, date);
    }
    return subjectDateMap;
  }

  const text = datesheetText.toUpperCase();
  const allowedSubjects = GRADE_SUBJECT_MAP[grade] || KNOWN_SUBJECTS;
  const datePattern = /(\d{1,2})\/(\d{1,2})\/(\d{2,4})/g;
  let match: RegExpExecArray | null;

  while ((match = datePattern.exec(text)) !== null) {
    const [fullMatch, day, month, year] = match;
    const fullYear = year.length === 2 ? `20${year}` : year;
    const isoDate = `${fullYear}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
    const startIdx = Math.max(0, match.index - 30);
    const endIdx = Math.min(text.length, match.index + fullMatch.length + 300);
    const contextLine = text.substring(startIdx, endIdx);

    for (const subject of allowedSubjects) {
      if (contextLine.includes(subject)) {
        const existing = subjectDateMap.get(subject);
        if (!existing || isoDate < existing) subjectDateMap.set(subject, isoDate);
      }
    }
    if (/SPANISH\/FRENCH\/SANSKRIT/i.test(contextLine)) {
      for (const lang of ['SPANISH', 'FRENCH', 'SANSKRIT']) {
        if (allowedSubjects.includes(lang)) {
          const existing = subjectDateMap.get(lang);
          if (!existing || isoDate < existing) subjectDateMap.set(lang, isoDate);
        }
      }
    }
  }

  return subjectDateMap;
}

function extractChaptersFromSection(sectionText: string, subject: string): string[] {
  const chapters: string[] = [];
  const lines = sectionText.split(/\n/).map(l => l.trim()).filter(l => l.length > 0);
  let currentSection = '';
  let skipSubjectLine = true;

  for (const line of lines) {
    const upperLine = line.toUpperCase();
    if (skipSubjectLine && upperLine.includes(subject)) { skipSubjectLine = false; continue; }
    if (/^(PROSE|POETRY|GRAMMAR|CHAPTER|UNIT|MODULE)\b/i.test(line)) {
      const m = line.match(/^(PROSE|POETRY|GRAMMAR|CHAPTER|UNIT|MODULE)/i);
      if (m) currentSection = m[1].toUpperCase();
      continue;
    }
    const skipPatterns = [/^TSRS/i, /^THE SHRI RAM/i, /^FORM\s+[VIX]+/i, /^TERM\s+\d/i, /^CLUSTER/i, /^SYLLABUS/i, /^PAGE\s*\d/i, /^REFERENCE/i, /^20\d{2}/, /^QUE GUAY/i, /^MON PASSEPORT/i, /^LESSON\s+\d/i, /^साहित्य/, /^व्याकरण/];
    if (skipPatterns.some(p => p.test(line))) continue;

    const numberedMatch = line.match(/^(\d+)[\.\)]\s*(.+)/);
    if (numberedMatch) {
      let chapterName = numberedMatch[2].trim().replace(/\s*[\(\[].*?[\)\]]$/, '').trim();
      if (chapterName.length > 2 && chapterName.length < 150) {
        chapters.push(currentSection && currentSection !== 'GRAMMAR' ? `${currentSection}: ${chapterName}` : chapterName);
      }
      continue;
    }
    const letterMatch = line.match(/^[a-z][\.\)]\s*(.+)/i);
    if (letterMatch && currentSection === 'GRAMMAR') {
      const topic = letterMatch[1].trim();
      if (topic.length > 2 && topic.length < 100) chapters.push(`Grammar: ${topic}`);
      continue;
    }
    const bulletMatch = line.match(/^[•\-]\s*(.+)/);
    if (bulletMatch) {
      const item = bulletMatch[1].trim();
      if (item.length > 2 && item.length < 150) chapters.push(item);
    }
  }

  return chapters;
}

function extractSubjectsFromSyllabus(syllabusText: string, grade: string): Map<string, string[]> {
  const subjectChapters = new Map<string, string[]>();
  const allowedSubjects = GRADE_SUBJECT_MAP[grade] || KNOWN_SUBJECTS;
  const upperText = syllabusText.toUpperCase();
  const subjectPositions: { subject: string; position: number }[] = [];

  for (const subject of allowedSubjects) {
    const escapedSubject = subject.replace(/[&]/g, '\\$&');
    const patterns = [
      new RegExp(`(?:^|[\\s\\n])${escapedSubject}(?:[\\s\\n]|$)`, 'gi'),
      new RegExp(`(?:^|[\\s\\n/])${escapedSubject}(?:[\\s\\n/]|$)`, 'gi'),
    ];
    let found = false;
    for (const pattern of patterns) {
      let m: RegExpExecArray | null;
      while ((m = pattern.exec(upperText)) !== null) {
        const actualStart = upperText.indexOf(subject, m.index);
        if (actualStart !== -1) { subjectPositions.push({ subject, position: actualStart }); found = true; break; }
      }
      if (found) break;
    }
  }

  subjectPositions.sort((a, b) => a.position - b.position);
  const processed = new Set<string>();

  for (let i = 0; i < subjectPositions.length; i++) {
    const { subject, position } = subjectPositions[i];
    if (processed.has(subject)) continue;
    processed.add(subject);
    const nextPosition = i < subjectPositions.length - 1 ? subjectPositions[i + 1].position : syllabusText.length;
    const chapters = extractChaptersFromSection(syllabusText.substring(position, nextPosition), subject);
    if (chapters.length > 0) subjectChapters.set(subject, chapters);
  }

  const languages = ['FRENCH', 'SPANISH', 'SANSKRIT'];
  const foundLanguage = languages.find(lang => subjectChapters.has(lang));
  if (foundLanguage) {
    const languageChapters = subjectChapters.get(foundLanguage)!;
    for (const lang of languages) {
      if (allowedSubjects.includes(lang) && !subjectChapters.has(lang)) {
        subjectChapters.set(lang, [...languageChapters]);
      }
    }
  }

  return subjectChapters;
}

function parseSubjectsFromText(syllabusText: string, datesheetText: string, grade: string) {
  const dateMap = extractDatesForGrade(datesheetText, grade);
  const syllabusMap = extractSubjectsFromSyllabus(syllabusText, grade);

  console.log('Grade:', grade);
  console.log('Date map entries:', Array.from(dateMap.entries()));
  console.log('Syllabus subjects found:', Array.from(syllabusMap.keys()));

  const subjects: { name: string; chapters: string[]; examDate: string }[] = [];

  for (const [subjectName, chapters] of syllabusMap.entries()) {
    let examDate = dateMap.get(subjectName) || '';
    if (!examDate) {
      for (const [dateSubject, date] of dateMap.entries()) {
        const hasMatch = subjectName.split(/\s+/).some(sw =>
          dateSubject.split(/\s+/).some(dw => sw.length > 3 && dw.length > 3 && (sw === dw || sw.includes(dw) || dw.includes(sw)))
        );
        if (hasMatch) { examDate = date; break; }
      }
    }
    if (!examDate) {
      const d = new Date();
      d.setDate(d.getDate() + 30);
      examDate = d.toISOString().split('T')[0];
    }
    if (chapters.length > 0) subjects.push({ name: subjectName, chapters, examDate });
  }

  return subjects.sort((a, b) => a.examDate.localeCompare(b.examDate));
}

app.post(
  '/api/parse-pdfs',
  upload.fields([{ name: 'syllabus', maxCount: 1 }, { name: 'datesheet', maxCount: 1 }]),
  async (req, res) => {
    try {
      const files = req.files as Record<string, Express.Multer.File[]>;
      const syllabusFile = files?.syllabus?.[0];
      const datesheetFile = files?.datesheet?.[0];
      const grade = (req.body.grade as string) || '6';

      if (!syllabusFile || !datesheetFile) {
        return res.status(400).json({ error: 'Both syllabus and datesheet PDFs are required' });
      }

      const syllabusText = await extractTextFromPDF(new Uint8Array(syllabusFile.buffer));
      const datesheetText = await extractTextFromPDF(new Uint8Array(datesheetFile.buffer));

      console.log('Grade selected:', grade);
      console.log('Syllabus text preview:', syllabusText.substring(0, 2000));
      console.log('Datesheet text preview:', datesheetText.substring(0, 2000));

      const subjects = parseSubjectsFromText(syllabusText, datesheetText, grade);

      console.log('Extracted subjects:', JSON.stringify(subjects, null, 2));

      if (subjects.length === 0) {
        return res.status(400).json({
          error: 'Could not extract subjects from PDFs. Please ensure they contain valid syllabus and exam date information for your selected grade.',
          debug: { grade, syllabusPreview: syllabusText.substring(0, 2000), datesheetPreview: datesheetText.substring(0, 2000) },
        });
      }

      return res.json({ subjects });
    } catch (e) {
      console.error('parse-pdfs error:', e);
      return res.status(500).json({ error: e instanceof Error ? e.message : 'Failed to parse PDFs' });
    }
  }
);

// ─── Quiz Generation ──────────────────────────────────────────────────────────

app.post('/api/generate-quiz', upload.any(), async (req, res) => {
  try {
    const { quizType = 'mcq', difficulty = 'medium', chapterName = 'Chapter', subjectName = 'Subject' } = req.body;
    const images = (req.files as Express.Multer.File[]).filter(f => f.fieldname.startsWith('image'));

    const anthropicKey = process.env.ANTHROPIC_API_KEY;
    if (!anthropicKey || images.length === 0) {
      return res.status(400).json({ error: 'Anthropic API key or images missing' });
    }

    const client = new Anthropic({ apiKey: anthropicKey });

    const imageContents = images.map(img => ({
      type: 'image' as const,
      source: {
        type: 'base64' as const,
        media_type: img.mimetype as 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp',
        data: img.buffer.toString('base64'),
      },
    }));

    const difficultyDescriptions: Record<string, string> = {
      easy: 'basic recall and straightforward concepts - questions a student should be able to answer after a first read',
      medium: 'application and understanding - questions that require applying concepts and making connections',
      hard: 'analysis and critical thinking - challenging questions that require deep understanding and synthesis',
    };
    const difficultyDesc = difficultyDescriptions[difficulty] || difficultyDescriptions.medium;

    let prompt: string;
    let result: object;

    if (quizType === 'mcq') {
      prompt = `You are an expert teacher creating exam questions. Analyze the uploaded chapter pages from "${chapterName}" (${subjectName}) and generate exactly 12 multiple choice questions based ONLY on the content visible in these images.

Difficulty level: ${difficulty.toUpperCase()} - ${difficultyDesc}

Rules:
- Questions must be directly based on content from the images
- Each question must have exactly 4 answer options (A, B, C, D)
- Only one option should be correct
- Include a brief explanation for the correct answer
- All 12 questions should match the ${difficulty} difficulty level
- Cover different parts of the chapter content

Respond with ONLY valid JSON in this exact format, no markdown, no extra text:
{
  "mcqQuestions": [
    {
      "question": "Question text here?",
      "options": ["Option A", "Option B", "Option C", "Option D"],
      "correctIndex": 0,
      "explanation": "Brief explanation of why this answer is correct."
    }
  ]
}`;

      const response = await client.messages.create({
        model: 'claude-sonnet-4-20250514',
        max_tokens: 4096,
        messages: [{ role: 'user', content: [...imageContents, { type: 'text', text: prompt }] }],
      });

      const rawText = response.content[0].type === 'text' ? response.content[0].text : '';
      let parsed: { mcqQuestions: unknown[] };
      try { parsed = JSON.parse(rawText); }
      catch { const m = rawText.match(/\{[\s\S]*\}/); if (!m) throw new Error('Could not parse quiz response from AI'); parsed = JSON.parse(m[0]); }
      result = { mcqQuestions: parsed.mcqQuestions };

    } else {
      prompt = `You are an expert teacher creating exam questions. Analyze the uploaded chapter pages from "${chapterName}" (${subjectName}) and generate exactly 10 short and long answer questions based ONLY on the content visible in these images.

Difficulty level: ${difficulty.toUpperCase()} - ${difficultyDesc}

Rules:
- Questions must be directly based on content from the images
- Generate a mix of short answer (1-2 sentences) and long answer (paragraph) questions
- Include a sample answer for each question
- All questions should match the ${difficulty} difficulty level
- Cover different parts of the chapter content
- Aim for about 6 short and 4 long answer questions

Respond with ONLY valid JSON in this exact format, no markdown, no extra text:
{
  "shortLongQuestions": [
    {
      "question": "Question text here?",
      "type": "short",
      "sampleAnswer": "A brief 1-2 sentence sample answer."
    },
    {
      "question": "Question text here?",
      "type": "long",
      "sampleAnswer": "A detailed paragraph-length sample answer explaining the concept thoroughly."
    }
  ]
}`;

      const response = await client.messages.create({
        model: 'claude-sonnet-4-20250514',
        max_tokens: 4096,
        messages: [{ role: 'user', content: [...imageContents, { type: 'text', text: prompt }] }],
      });

      const rawText = response.content[0].type === 'text' ? response.content[0].text : '';
      let parsed: { shortLongQuestions: unknown[] };
      try { parsed = JSON.parse(rawText); }
      catch { const m = rawText.match(/\{[\s\S]*\}/); if (!m) throw new Error('Could not parse quiz response from AI'); parsed = JSON.parse(m[0]); }
      result = { shortLongQuestions: parsed.shortLongQuestions };
    }

    return res.json(result);
  } catch (e) {
    console.error('generate-quiz error:', e);
    return res.status(500).json({ error: e instanceof Error ? e.message : 'Failed to generate quiz' });
  }
});

// ─── Serve frontend in production ─────────────────────────────────────────────

if (process.env.NODE_ENV === 'production') {
  const distPath = path.join(__dirname, '..', 'dist');
  app.use(express.static(distPath));
  app.get('*', (_req, res) => {
    res.sendFile(path.join(distPath, 'index.html'));
  });
}

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
