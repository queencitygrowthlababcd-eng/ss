import { useState, useEffect, useCallback } from "react";
import { getSessionId } from "@/integrations/supabase/client";
import { Subject, DayPlan, DayTask, StudyPace } from "@/lib/planGenerator";
import { toast } from "sonner";
import { RewardState, calculateReward } from "@/lib/rewards";

export function useStudyPlan() {
  const [planId, setPlanId] = useState<string | null>(
    () => localStorage.getItem("current-plan-id")
  );
  const [extractedSubjects, setExtractedSubjects] = useState<Subject[]>([]);
  const [plan, setPlan] = useState<DayPlan[] | null>(null);
  const [checkedTasks, setCheckedTasks] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(true);
  const [rewardState, setRewardState] = useState<RewardState>({
    totalPoints: 0,
    chaptersCompletedToday: 0,
    lastActivityDate: new Date().toISOString().split('T')[0],
  });

  // Load existing plan from DB on mount
  useEffect(() => {
    if (!planId) {
      setLoading(false);
      return;
    }

    const loadPlan = async () => {
      try {
        const res = await fetch(`/api/plans/${planId}`);
        if (!res.ok) throw new Error("Failed to load plan");
        const { plan: planData, tasks, subjects } = await res.json();

        if (planData) {
          setRewardState({
            totalPoints: planData.total_points || 0,
            chaptersCompletedToday: planData.chapters_completed_today || 0,
            lastActivityDate: planData.last_activity_date || new Date().toISOString().split('T')[0],
          });
        }

        if (!tasks || tasks.length === 0) {
          localStorage.removeItem("current-plan-id");
          setPlanId(null);
          setLoading(false);
          return;
        }

        // Group tasks by date
        const dayMap = new Map<string, DayTask[]>();
        const completed = new Set<string>();

        tasks.forEach((t: any) => {
          const dateStr = typeof t.date === "string" ? t.date.split("T")[0] : t.date;
          if (!dayMap.has(dateStr)) dayMap.set(dateStr, []);
          dayMap.get(dateStr)!.push({
            subject: t.subject,
            chapters: t.chapters,
            type: t.type as "study" | "revision" | "exam",
          });
          if (t.is_completed) {
            completed.add(`${dateStr}-${dayMap.get(dateStr)!.length - 1}`);
          }
        });

        const loadedPlan: DayPlan[] = Array.from(dayMap.entries())
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([date, tasks]) => ({ date, tasks }));

        setPlan(loadedPlan);
        setCheckedTasks(completed);

        if (subjects) {
          setExtractedSubjects(
            subjects.map((s: any, i: number) => ({
              id: String(i),
              name: s.name,
              chapters: s.chapters,
              examDate: typeof s.exam_date === "string" ? s.exam_date.split("T")[0] : s.exam_date,
            }))
          );
        }
      } catch (err) {
        console.error("Failed to load plan:", err);
      } finally {
        setLoading(false);
      }
    };

    loadPlan();
  }, [planId]);

  // Save a new plan to DB
  const savePlan = useCallback(
    async (subjects: Subject[], pace: StudyPace, generatedPlan: DayPlan[]) => {
      try {
        const taskRows: any[] = [];
        generatedPlan.forEach((day) => {
          day.tasks.forEach((task) => {
            taskRows.push({
              date: day.date,
              subject: task.subject,
              chapters: task.chapters,
              type: task.type,
            });
          });
        });

        const res = await fetch("/api/plans", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            hoursPerDay: pace.hoursPerDay,
            minutesPerChapter: pace.minutesPerChapter,
            sessionId: getSessionId(),
            subjects: subjects.map((s) => ({
              name: s.name,
              chapters: s.chapters,
              examDate: s.examDate,
            })),
            tasks: taskRows,
          }),
        });

        if (!res.ok) throw new Error("Failed to save plan");
        const { id: newPlanId } = await res.json();

        localStorage.setItem("current-plan-id", newPlanId);
        setPlanId(newPlanId);
        setPlan(generatedPlan);
        setExtractedSubjects(subjects);
        setCheckedTasks(new Set());
      } catch (err) {
        console.error("Failed to save plan:", err);
        toast.error("Failed to save plan to database.");
      }
    },
    []
  );

  // Toggle task completion in DB
  const toggleTask = useCallback(
    async (taskKey: string) => {
      if (!planId || !plan) return;

      const [dateStr, indexStr] = taskKey.split(/-(?=\d+$)/);
      const taskIndex = parseInt(indexStr);
      const isNowCompleted = !checkedTasks.has(taskKey);

      // Optimistic update
      setCheckedTasks((prev) => {
        const next = new Set(prev);
        if (next.has(taskKey)) next.delete(taskKey);
        else next.add(taskKey);
        return next;
      });

      // Calculate rewards
      const { newState, event } = calculateReward(rewardState, isNowCompleted);
      setRewardState(newState);

      // Show reward notification
      if (event) {
        if (event.type === 'confetti') {
          toast.success(event.message, {
            description: event.encouragement,
            duration: 8000,
          });
        } else if (event.type === 'break_time') {
          toast.success(event.message, {
            description: event.encouragement,
            duration: 8000,
          });
        } else if (event.type === 'points_earned') {
          toast.success(`+${event.points} points!`, {
            description: event.message,
            duration: 4000,
          });
        } else if (event.type === 'points_deducted') {
          toast.info(event.message, {
            duration: 3000,
          });
        }
      }

      // Update DB — toggle task and save reward state atomically
      await fetch(`/api/plans/${planId}/task`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          date: dateStr,
          taskIndex,
          isCompleted: isNowCompleted,
          totalPoints: newState.totalPoints,
          chaptersCompletedToday: newState.chaptersCompletedToday,
          lastActivityDate: newState.lastActivityDate,
        }),
      });

      return event;
    },
    [planId, plan, checkedTasks, rewardState]
  );

  // Save reminder settings to DB
  const saveReminderSettings = useCallback(
    async (time: string, enabled: boolean) => {
      if (!planId) return;
      await fetch(`/api/plans/${planId}/reminder`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reminderTime: time, reminderEnabled: enabled }),
      });
    },
    [planId]
  );

  // Reset plan
  const resetPlan = useCallback(() => {
    localStorage.removeItem("current-plan-id");
    setPlanId(null);
    setPlan(null);
    setExtractedSubjects([]);
    setCheckedTasks(new Set());
  }, []);

  return {
    planId,
    extractedSubjects,
    plan,
    checkedTasks,
    loading,
    savePlan,
    toggleTask,
    saveReminderSettings,
    resetPlan,
    setExtractedSubjects,
    setPlan,
    rewardState,
  };
}
