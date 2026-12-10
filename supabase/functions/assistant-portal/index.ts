import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

const headers = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false, autoRefreshToken: false },
});
const normCode = (v: unknown) => String(v ?? "").trim().toUpperCase();
const normLogin = (v: unknown) => String(v ?? "").trim().toLowerCase();
const authAttempts = new Map<string, { count: number; resetAt: number }>();
function allowAuthAttempt(key: string) {
  const now = Date.now();
  let item = authAttempts.get(key);
  if (!item || item.resetAt <= now) {
    item = { count: 0, resetAt: now + 15 * 60 * 1000 };
    authAttempts.set(key, item);
  }
  if (item.count >= 8) return false;
  item.count++;
  if (authAttempts.size > 10000) {
    for (const [k, v] of authAttempts) if (v.resetAt <= now) authAttempts.delete(k);
  }
  return true;
}
function clearAuthAttempts(key: string) { authAttempts.delete(key); }
const enc = new TextEncoder();
const hashPin = async (pin: string) => {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(pin));
  return Array.from(new Uint8Array(digest)).map(x => x.toString(16).padStart(2, "0")).join("");
};
async function workspace(code: string) {
  const { data, error } = await admin.from("teacher_workspaces")
    .select("teacher_id,data,updated_at").contains("class_codes", [code]).limit(2);
  if (error) throw error;
  return (data ?? []).find((row: any) => (row.data?.classes ?? []).some((c: any) => normCode(c.code) === code)) ?? null;
}
function reply(status: number, body: any) { return { status, body }; }
function snapshot(data: any, cls: any, student: any, assistant: any) {
  const earnings = (data.assistantPayroll ?? []).filter((x: any) => x.assistantId === student.id);
  return {
    role: "assistant", assistant: { id: student.id, name: student.name, xp: earnings.reduce((n: number, x: any) => n + Number(x.points || 0), 0) },
    class: { id: cls.id, name: cls.name }, students: (data.students ?? []).filter((x: any) => x.classId === cls.id && x.id !== student.id).map((x: any) => ({ id: x.id, name: x.name, balance: x.balance, total: x.total })),
    actions: Array.isArray(data.actions) ? data.actions : [], settings: { cap: Number(data.settings?.cap ?? 50) },
    ledger: (data.ledger ?? []).filter((x: any) => x.assistantId === student.id).slice(0, 100),
    salaryEntries: earnings.slice(0, 100),
  };
}
async function run(body: any) {
  const code = normCode(body.classCode), login = normLogin(body.login);
  const pin = String(body.pin ?? "");
  if (!code || !/^[a-z0-9._-]{3,32}$/.test(login) || !/^\d{6}$/.test(pin)) return reply(400, { error: "Нужны код класса, логин и шестизначный PIN." });
  const attemptKey = code + ":" + login;
  if (!allowAuthAttempt(attemptKey)) return reply(429, { error: "Слишком много попыток входа. Подожди 15 минут и попробуй снова." });
  const pinHash = await hashPin(pin);

  for (let attempt = 0; attempt < 4; attempt++) {
    const row = await workspace(code);
    if (!row) return reply(404, { error: "Класс с таким кодом не найден." });
    const data = structuredClone(row.data ?? {});
    const cls = (data.classes ?? []).find((x: any) => normCode(x.code) === code);
    const student = (data.students ?? []).find((x: any) => x.classId === cls?.id && normLogin(x.login) === login);
    if (!student) return reply(404, { error: "Ученик не найден в этом классе." });
    const assignment = (data.assistants ?? []).find((x: any) => x.studentId === student.id && x.classId === cls.id && x.active === true);
    if (!assignment || assignment.pinHash !== pinHash) return reply(403, { error: "Помощник не назначен или PIN неверный. Попроси преподавателя проверить назначение." });
    clearAuthAttempts(attemptKey);

    const now = new Date().toISOString();
    if (body.action === "login" || body.action === "refresh") {
      return reply(200, { ok: true, ...snapshot(data, cls, student, assignment) });
    }
    if (body.action === "award") {
      const target = (data.students ?? []).find((x: any) => x.id === String(body.studentId) && x.classId === cls.id);
      if (!target || target.id === student.id) return reply(400, { error: "Выбери другого ученика из своего класса." });
      const amount = Number(body.points);
      const reason = String(body.reason ?? "").trim().slice(0, 160);
      if (!Number.isSafeInteger(amount) || amount <= 0 || amount > 100) return reply(400, { error: "Начисление должно быть от 1 до 100 XP." });
      if (!reason) return reply(400, { error: "Укажи причину начисления." });
      const earnedToday = (data.ledger ?? []).filter((x: any) => x.studentId === target.id && Number(x.points) > 0 && new Date(x.date).toDateString() === new Date().toDateString()).reduce((n: number, x: any) => n + Number(x.points), 0);
      if (earnedToday + amount > Number(data.settings?.cap ?? 50)) return reply(409, { error: "Дневной лимит этого ученика будет превышен." });
      target.balance = Number(target.balance ?? 0) + amount;
      target.total = Math.max(Number(target.total ?? 0), 0) + amount;
      data.ledger = data.ledger ?? [];
      data.assistantPayroll = data.assistantPayroll ?? [];
      const auditId = crypto.randomUUID();
      data.ledger.unshift({ id: auditId, studentId: target.id, studentName: target.name, points: amount, reason, date: now, assistantId: student.id, assistantName: student.name, source: "assistant" });
      data.assistantPayroll.unshift({ id: crypto.randomUUID(), assistantId: student.id, assistantName: student.name, points: 60, date: now, ledgerId: auditId, reason: "Оплата за проверку и начисление XP" });
      const { data: saved, error } = await admin.from("teacher_workspaces").update({ data, updated_at: now })
        .eq("teacher_id", row.teacher_id).eq("updated_at", row.updated_at).select("teacher_id").maybeSingle();
      if (error) throw error;
      if (!saved) continue;
      return reply(200, { ok: true, message: "XP начислены, +60 HP за работу помощника!", ...snapshot(data, cls, student, assignment) });
    }
    return reply(400, { error: "Неизвестное действие." });
  }
  return reply(409, { error: "Данные одновременно изменились. Обнови раздел и повтори." });
}
Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers });
  if (req.method !== "POST") return new Response(JSON.stringify({ error: "Method not allowed" }), { status: 405, headers: { ...headers, "Content-Type": "application/json" } });
  try {
    const result = await run(await req.json());
    return new Response(JSON.stringify(result.body), { status: result.status, headers: { ...headers, "Content-Type": "application/json" } });
  } catch (error) {
    console.error("assistant-portal error", error);
    return new Response(JSON.stringify({ error: "Не удалось выполнить запрос. Попробуй ещё раз." }), { status: 500, headers: { ...headers, "Content-Type": "application/json" } });
  }
});
