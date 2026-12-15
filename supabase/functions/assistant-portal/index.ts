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
async function verifyStudentPin(pin: string, stored: string) {
  const parts = String(stored || "").split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2") return false;
  const iterations = Number(parts[1]);
  if (!Number.isInteger(iterations) || iterations < 100000 || iterations > 300000) return false;
  const fromHex = (hex: string) => new Uint8Array((hex.match(/.{1,2}/g) || []).map(x => parseInt(x, 16)));
  const salt = fromHex(parts[2]);
  if (salt.length !== 16 || !/^[0-9a-f]{64}$/i.test(parts[3])) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(pin), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt, iterations, hash: "SHA-256" }, key, 256);
  const actual = Array.from(new Uint8Array(bits)).map(x => x.toString(16).padStart(2, "0")).join("");
  return actual === parts[3].toLowerCase();
}
async function workspace(code: string) {
  const { data, error } = await admin.from("teacher_workspaces")
    .select("teacher_id,data,updated_at").contains("class_codes", [code]).limit(2);
  if (error) throw error;
  return (data ?? []).find((row: any) => (row.data?.classes ?? []).some((c: any) => normCode(c.code) === code)) ?? null;
}
function reply(status: number, body: any) { return { status, body }; }
function snapshot(data: any, cls: any, student: any, assistant: any) {
  const earnings = (data.assistantPayroll ?? []).filter((x: any) => x.assistantId === student.id);
  const workDate = new Date().toISOString().slice(0, 10);
  const peers = (data.students ?? []).filter((x: any) => x.classId === cls.id && x.id !== student.id);
  const ratedIds = new Set((data.ledger ?? [])
    .filter((x: any) => x.assistantId === student.id &&
      (x.assistantWorkDate === workDate || (!x.assistantWorkDate && String(x.date ?? "").slice(0, 10) === workDate)))
    .map((x: any) => x.studentId));
  return {
    role: "assistant", assistant: { id: student.id, name: student.name, xp: earnings.reduce((n: number, x: any) => n + Number(x.points || 0), 0) },
    class: { id: cls.id, name: cls.name }, students: peers.map((x: any) => ({ id: x.id, name: x.name, balance: x.balance, total: x.total })),
    actions: Array.isArray(data.actions) ? data.actions : [], settings: { cap: Number(data.settings?.cap ?? 50) },
    ledger: (data.ledger ?? []).filter((x: any) => x.assistantId === student.id).slice(0, 100),
    salaryEntries: earnings.slice(0, 100),
    workProgress: { workDate, total: peers.length, rated: peers.filter((x: any) => ratedIds.has(x.id)).length,
      pending: peers.filter((x: any) => !ratedIds.has(x.id)).map((x: any) => x.id),
      salaryPaid: earnings.some((x: any) => x.classId === cls.id && x.workDate === workDate) },
  };
}
async function run(body: any) {
  const code = normCode(body.classCode), login = normLogin(body.login);
  const pin = String(body.pin ?? "");
  if (!code || !/^[a-z0-9._-]{3,32}$/.test(login) || !/^\d{6}$/.test(pin)) return reply(400, { error: "Нужны код класса, логин и шестизначный PIN." });
  const attemptKey = code + ":" + login;
  if (!allowAuthAttempt(attemptKey)) return reply(429, { error: "Слишком много попыток входа. Подожди 15 минут и попробуй снова." });

  for (let attempt = 0; attempt < 4; attempt++) {
    const row = await workspace(code);
    if (!row) return reply(404, { error: "Класс с таким кодом не найден." });
    const data = structuredClone(row.data ?? {});
    const cls = (data.classes ?? []).find((x: any) => normCode(x.code) === code);
    const student = (data.students ?? []).find((x: any) => x.classId === cls?.id && normLogin(x.login) === login);
    if (!student) return reply(404, { error: "Ученик не найден в этом классе." });
    const assignment = (data.assistants ?? []).find((x: any) => x.studentId === student.id && x.classId === cls.id && x.active === true);
    if (!assignment) return reply(403, { error: "Помощник не назначен. Попроси преподавателя проверить назначение." });
    if (!student.pinHash || !await verifyStudentPin(pin, student.pinHash)) return reply(403, { error: "Неверный логин или PIN." });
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
      const workDate = now.slice(0, 10);
      data.ledger = data.ledger ?? [];
      data.assistantPayroll = data.assistantPayroll ?? [];
      const alreadyRated = data.ledger.some((x: any) =>
        x.assistantId === student.id && x.studentId === target.id &&
        (x.assistantWorkDate === workDate || (!x.assistantWorkDate && String(x.date ?? "").slice(0, 10) === workDate)));
      if (alreadyRated) return reply(409, { error: "Сегодня ты уже оценил этого одногруппника. Переходи к следующему." });
      const earnedToday = data.ledger.filter((x: any) => x.studentId === target.id && Number(x.points) > 0 &&
        new Date(x.date).toDateString() === new Date().toDateString()).reduce((n: number, x: any) => n + Number(x.points), 0);
      if (earnedToday + amount > Number(data.settings?.cap ?? 50)) return reply(409, { error: "Дневной лимит этого ученика будет превышен." });
      target.balance = Number(target.balance ?? 0) + amount;
      target.total = Math.max(Number(target.total ?? 0), 0) + amount;
      const auditId = crypto.randomUUID();
      data.ledger.unshift({ id: auditId, studentId: target.id, studentName: target.name, points: amount, reason, date: now,
        assistantId: student.id, assistantName: student.name, source: "assistant", assistantWorkDate: workDate });
      const peers = (data.students ?? []).filter((x: any) => x.classId === cls.id && x.id !== student.id);
      const ratedIds = new Set(data.ledger.filter((x: any) => x.assistantId === student.id &&
        (x.assistantWorkDate === workDate || (!x.assistantWorkDate && String(x.date ?? "").slice(0, 10) === workDate))).map((x: any) => x.studentId));
      const completed = peers.length > 0 && peers.every((x: any) => ratedIds.has(x.id));
      // Legacy payroll rows had no workDate/classId and paid per award. Treat any same-day legacy payment as paid to avoid a migration double reward.
      const alreadyPaid = data.assistantPayroll.some((x: any) => x.assistantId === student.id &&
        (x.classId === cls.id && x.workDate === workDate ||
          !x.workDate && String(x.date ?? "").slice(0, 10) === workDate));
      let salaryPaid = false;
      if (completed && !alreadyPaid) {
        data.assistantPayroll.unshift({ id: crypto.randomUUID(), assistantId: student.id, assistantName: student.name,
          classId: cls.id, workDate, points: 60, date: now, reason: "Зарплата за полный обход класса" });
        salaryPaid = true;
      }
      const { data: saved, error } = await admin.from("teacher_workspaces").update({ data, updated_at: now })
        .eq("teacher_id", row.teacher_id).eq("updated_at", row.updated_at).select("teacher_id").maybeSingle();
      if (error) throw error;
      if (!saved) continue;
      const message = salaryPaid ? "Все одногруппники оценены! +60 HP за полный обход класса." :
        "XP начислены. Осталось оценить: " + Math.max(0, peers.length - ratedIds.size) + ".";
      return reply(200, { ok: true, message, salaryPaid, ...snapshot(data, cls, student, assignment) });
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
