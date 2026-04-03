-- Studdy Buddy — Replit PostgreSQL schema
-- Run this once against your Replit database to create all tables.

CREATE TABLE IF NOT EXISTS study_plans (
  id UUID NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  session_id TEXT,
  hours_per_day INTEGER NOT NULL DEFAULT 4,
  minutes_per_chapter INTEGER DEFAULT 60,
  reminder_time TEXT,
  reminder_enabled BOOLEAN NOT NULL DEFAULT false,
  notification_sound_enabled BOOLEAN DEFAULT true,
  notification_title TEXT DEFAULT 'Time to Study!',
  notification_message TEXT DEFAULT 'Open your study plan and get started with today''s tasks!',
  total_points INTEGER DEFAULT 0,
  chapters_completed_today INTEGER DEFAULT 0,
  last_activity_date DATE DEFAULT CURRENT_DATE,
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS subjects (
  id UUID NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  plan_id UUID NOT NULL REFERENCES study_plans(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  chapters TEXT[] NOT NULL DEFAULT '{}',
  exam_date DATE NOT NULL,
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS day_tasks (
  id UUID NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  plan_id UUID NOT NULL REFERENCES study_plans(id) ON DELETE CASCADE,
  date DATE NOT NULL,
  subject TEXT NOT NULL,
  chapters TEXT[] NOT NULL DEFAULT '{}',
  type TEXT NOT NULL CHECK (type IN ('study', 'revision', 'exam')),
  is_completed BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_subjects_plan_id ON subjects(plan_id);
CREATE INDEX IF NOT EXISTS idx_day_tasks_plan_id ON day_tasks(plan_id);
CREATE INDEX IF NOT EXISTS idx_day_tasks_date ON day_tasks(date);
