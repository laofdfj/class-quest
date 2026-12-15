import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const admin = createClient(supabaseUrl, serviceRoleKey, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const normalizeCode = (value: unknown) => String(value ?? "").trim().toUpperCase();
const normalizeLogin = (value: unknown) => String(value ?? "").trim().toLowerCase();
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

function snapshot(data: any, classItem: any, student: any) {
  return {
    class: { id: classItem.id, name: classItem.name },
    student: Object.fromEntries(Object.entries(student).filter(([key]) => !["pin", "pinHash", "passwordHash", "passwordSalt"].includes(key))),
    prizes: Array.isArray(data.prizes) ? data.prizes : [],
    settings: { budget: Number(data.settings?.budget ?? 1500) },
    ledger: (data.ledger ?? [])
      .filter((entry: any) => entry.studentId === student.id)
      .sort((a: any, b: any) => Date.parse(b.date) - Date.parse(a.date)),
    // Show assistant salary only to the student who earned it.
    salaryEntries: (data.assistantPayroll ?? [])
      .filter((entry: any) => entry.assistantId === student.id)
      .sort((a: any, b: any) => Date.parse(b.date) - Date.parse(a.date)),
    orders: (data.orders ?? [])
      .filter((order: any) => order.studentId === student.id)
      .sort((a: any, b: any) => Date.parse(b.date) - Date.parse(a.date)),
    messages: (data.messages ?? [])
      .filter((message: any) => message.studentId === student.id)
      .sort((a: any, b: any) => Date.parse(b.date) - Date.parse(a.date)),
  };
}

async function findWorkspace(code: string) {
  const { data, error } = await admin
    .from("teacher_workspaces")
    .select("teacher_id,data,class_codes,updated_at")
    .contains("class_codes", [code])
    .limit(2);
  if (error) throw error;
  const row = (data ?? []).find((item: any) =>
    (item.data?.classes ?? []).some((c: any) => normalizeCode(c.code) === code)
  );
  if (!row) return null;
  return row;
}

async function handleStudentAction(body: any) {
  const code = normalizeCode(body.classCode);
  const login = normalizeLogin(body.login);
  const pin = String(body.pin ?? "");
  if (!code || !/^[a-z0-9._-]{3,32}$/.test(login) || !/^\d{6}$/.test(pin)) return { status: 400, body: { error: "Введите код класса, логин и шестизначный PIN." } };
  const attemptKey = code + ":" + login;
  if (!allowAuthAttempt(attemptKey)) return { status: 429, body: { error: "Слишком много попыток входа. Подожди 15 минут и попробуй снова." } };
  for (let attempt = 0; attempt < 4; attempt++) {
    const row = await findWorkspace(code);
    if (!row) return { status: 404, body: { error: "Класс с таким кодом не найден." } };
    const data = structuredClone(row.data ?? {});
    const classItem = (data.classes ?? []).find((c: any) => normalizeCode(c.code) === code);
    const student = (data.students ?? []).find((s: any) => s.classId === classItem?.id && normalizeLogin(s.login) === login);
    if (!classItem || !student) return { status: 403, body: { error: "Неверный логин или PIN." } };
    if (!student.pinHash) return { status: 403, body: { error: "Для этого ученика ещё не настроен PIN. Попроси преподавателя обновить данные аккаунта." } };
    if (!await verifyStudentPin(pin, student.pinHash)) return { status: 403, body: { error: "Неверный логин или PIN." } };
    clearAuthAttempts(attemptKey);
    if (body.action === "send_message") {
      const text = String(body.text ?? "").trim();
      if (!text || text.length > 500) return { status: 400, body: { error: "Сообщение должно содержать от 1 до 500 символов." } };
      data.messages = Array.isArray(data.messages) ? data.messages : [];
      const recent = data.messages.filter((message: any) => message.studentId === student.id && Date.now() - Date.parse(message.date) < 10 * 60 * 1000).length;
      if (recent >= 3) return { status: 429, body: { error: "Можно отправить не больше трёх сообщений за 10 минут." } };
      const date = new Date().toISOString();
      data.messages.unshift({ id: crypto.randomUUID(), studentId: student.id, studentName: student.name, classId: classItem.id, className: classItem.name, text, date, read: false });
      const { data: updated, error } = await admin.from("teacher_workspaces").update({ data, updated_at: date })
        .eq("teacher_id", row.teacher_id).eq("updated_at", row.updated_at).select("teacher_id").maybeSingle();
      if (error) throw error;
      if (!updated) continue;
      return { status: 200, body: { ok: true, ...snapshot(data, classItem, student) } };
    }
    if (body.action !== "purchase") return { status: 200, body: { ok: true, ...snapshot(data, classItem, student) } };
    const prizeIndex = Number(body.prizeIndex);
    if (!Number.isInteger(prizeIndex) || prizeIndex < 0 || prizeIndex >= (data.prizes ?? []).length) return { status: 400, body: { error: "Приз не найден." } };
    const prize = data.prizes[prizeIndex], price = Number(prize?.[3]), cost = Number(prize?.[4]), stock = Number(prize?.[5]);
    if (!prize || !Number.isFinite(price) || !Number.isFinite(cost)) return { status: 400, body: { error: "Некорректные данные приза." } };
    if (stock === 0) return { status: 409, body: { error: "Этот приз закончился." } };
    if (Number(student.balance ?? 0) < price) return { status: 409, body: { error: "Пока не хватает XP." } };
    const now = new Date();
    const spent = (data.orders ?? []).filter((o: any) => o.status !== "cancelled" && new Date(o.date).getMonth() === now.getMonth() && new Date(o.date).getFullYear() === now.getFullYear()).reduce((sum: number, o: any) => sum + Number(o.cost ?? 0), 0);
    if (spent + cost > Number(data.settings?.budget ?? 1500)) return { status: 409, body: { error: "Месячный бюджет исчерпан." } };
    const date = now.toISOString();
    student.balance = Number(student.balance ?? 0) - price;
    if (stock > 0) prize[5] = stock - 1;
    data.orders = data.orders ?? []; data.ledger = data.ledger ?? [];
    data.orders.unshift({ id: crypto.randomUUID(), studentId: student.id, studentName: student.name, name: prize[1], cost, price, prizeIndex, status: "pending", date });
    data.ledger.unshift({ id: crypto.randomUUID(), studentId: student.id, studentName: student.name, points: -price, reason: "Покупка: " + prize[1], date, source: "student" });
    const { data: updated, error } = await admin.from("teacher_workspaces").update({ data, updated_at: date }).eq("teacher_id", row.teacher_id).eq("updated_at", row.updated_at).select("teacher_id").maybeSingle();
    if (error) throw error;
    if (!updated) continue;
    return { status: 200, body: { ok: true, ...snapshot(data, classItem, student) } };
  }
  return { status: 409, body: { error: "Данные изменились одновременно. Обновите страницу и повторите." } };
}
Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") {
    return new Response(JSON.stringify({ error: "Method not allowed" }), {
      status: 405, headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
  try {
    const body = await req.json();
    const result = await handleStudentAction(body);
    return new Response(JSON.stringify(result.body), {
      status: result.status, headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (error) {
    console.error("student-portal error", error);
    return new Response(JSON.stringify({ error: "Не удалось выполнить запрос. Попробуйте ещё раз." }), {
      status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
