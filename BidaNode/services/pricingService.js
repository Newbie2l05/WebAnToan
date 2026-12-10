// Dịch vụ tính tiền giờ chơi theo khung giờ linh hoạt & gói combo

function parseTimeToMinutes(timeStr) {
  if (!timeStr || typeof timeStr !== 'string') return null;
  const parts = timeStr.trim().split(':');
  if (parts.length < 2) return null;
  const h = Number(parts[0]);
  const m = Number(parts[1]);
  if (Number.isNaN(h) || Number.isNaN(m)) return null;
  return h * 60 + m;
}

function parsePricingConfig(raw) {
  if (!raw || !String(raw).trim()) return { enabled: false, slots: [] };
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!parsed) return { enabled: false, slots: [] };
    return {
      enabled: Boolean(parsed.enabled),
      slots: Array.isArray(parsed.slots)
        ? parsed.slots.filter((s) => s && s.start && s.end)
        : [],
    };
  } catch {
    return { enabled: false, slots: [] };
  }
}

function isSlotMatch(slot, date) {
  const day = date.getDay(); // 0 = Chủ nhật .. 6 = Thứ 7 (giống DayOfWeek của C#)
  if (Array.isArray(slot.days) && slot.days.length > 0 && !slot.days.includes(day)) {
    return false;
  }

  const startMin = parseTimeToMinutes(slot.start);
  const endMin = parseTimeToMinutes(slot.end);
  if (startMin === null || endMin === null) return false;

  const currentMin = date.getHours() * 60 + date.getMinutes();
  if (endMin > startMin) {
    return currentMin >= startMin && currentMin < endMin;
  }
  return currentMin >= startMin || currentMin < endMin;
}

function getSlotPrice(slot, tableType) {
  return String(tableType).toLowerCase() === 'vip'
    ? Math.max(0, Number(slot.vip_price || 0))
    : Math.max(0, Number(slot.standard_price || 0));
}

function calculateFlexibleAmount(config, startTime, endTime, tableType, fallbackPricePerHour) {
  const segments = [];
  if (endTime <= startTime) {
    return { amount: 0, segments };
  }

  if (!config.enabled || config.slots.length === 0) {
    const totalMinutes = Math.ceil((endTime - startTime) / 60000);
    const amount = Math.ceil((totalMinutes / 60) * fallbackPricePerHour);
    segments.push({
      label: 'Giờ chuẩn',
      minutes: totalMinutes,
      rate_per_hour: fallbackPricePerHour,
      amount,
    });
    return { amount, segments };
  }

  let total = 0;
  let cursor = new Date(startTime.getTime());

  while (cursor < endTime) {
    let next = new Date(cursor.getTime() + 60000);
    if (next > endTime) next = endTime;

    const matchedSlot = config.slots.find((slot) => isSlotMatch(slot, cursor));
    const rate = matchedSlot ? getSlotPrice(matchedSlot, tableType) : fallbackPricePerHour;
    const label = matchedSlot?.name || 'Giờ chuẩn';
    const diffMinutes = (next - cursor) / 60000;
    const minuteAmount = (rate * diffMinutes) / 60;
    total += minuteAmount;

    const last = segments[segments.length - 1];
    if (last && last.label === label && last.rate_per_hour === rate) {
      last.minutes += Math.round(diffMinutes);
      last.amount += minuteAmount;
    } else {
      segments.push({
        label,
        minutes: Math.round(diffMinutes),
        rate_per_hour: rate,
        amount: minuteAmount,
      });
    }

    cursor = next;
  }

  return {
    amount: Math.round(total),
    segments: segments.map((s) => ({ ...s, amount: Math.round(s.amount) })),
  };
}

// Tính chi tiết tiền giờ chơi (kèm combo nếu có)
async function calculatePlayPricing(
  connection,
  startTime,
  endTime,
  tableType,
  fallbackPricePerHour,
  comboHours,
  comboPrice
) {
  const [rows] = await connection.execute(
    "SELECT setting_value FROM settings WHERE setting_key = 'pricing_config' LIMIT 1"
  );
  const config = parsePricingConfig(rows[0]?.setting_value);

  const start = new Date(startTime);
  const end = new Date(endTime);
  const fallback = Number(fallbackPricePerHour || 0);
  const safeType = String(tableType || '').toLowerCase() === 'vip' ? 'vip' : 'standard';

  if (end <= start) {
    const comboAmt = Number(comboPrice || 0);
    return {
      total_minutes: 0,
      combo_minutes: 0,
      combo_amount: comboAmt,
      time_based_amount: 0,
      total_amount: comboAmt,
      segments: [],
    };
  }

  const totalMinutes = Math.ceil((end - start) / 60000);
  const comboDurationMinutes = Math.max(0, Number(comboHours || 0) * 60);
  const comboTotal = Math.max(0, Number(comboPrice || 0));

  if (comboDurationMinutes > 0 && comboTotal > 0) {
    const comboCoveredMinutes = Math.min(totalMinutes, comboDurationMinutes);
    const extraStart = new Date(start.getTime() + comboCoveredMinutes * 60000);
    const extra = calculateFlexibleAmount(config, extraStart, end, safeType, fallback);

    return {
      total_minutes: totalMinutes,
      combo_minutes: comboCoveredMinutes,
      combo_amount: comboTotal,
      time_based_amount: extra.amount,
      total_amount: comboTotal + extra.amount,
      segments: extra.segments,
    };
  }

  const base = calculateFlexibleAmount(config, start, end, safeType, fallback);
  return {
    total_minutes: totalMinutes,
    combo_minutes: 0,
    combo_amount: 0,
    time_based_amount: base.amount,
    total_amount: base.amount,
    segments: base.segments,
  };
}

module.exports = {
  calculatePlayPricing,
  parsePricingConfig,
};
