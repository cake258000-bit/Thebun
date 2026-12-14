import {
  DEFAULT_CAMERAS,
  DEFAULT_PROMOS,
  DEFAULT_REFLEX_IMAGE_URL,
  DEFAULT_RULES_LIST,
  DEFAULT_STORE_GROUP_CAMERA_IMAGE,
  DEFAULT_STORE_SETTINGS,
  HERO_IMAGE_PATH,
  PICKUP_MAP_IMAGE_PATH,
  POSTER_IMAGE_PATH,
} from '../storeConfig';
import {
  BLUEPRINT_LIMITS,
  DATE_KEY_PATTERN,
  ID_PATTERN,
  type AdminSecuritySettings,
  type AvailabilitySlot,
  type BookingOrder,
  type BookingStatus,
  type BunnyBackupBundleV1,
  type CameraItem,
  type CustomerReceiptTicket,
  type DeliveryStatus,
  type HandoffMethod,
  type LocalStorageUsageStats,
  type MemberProfile,
  type MemberTier,
  type PromoCode,
  type PromoValidationResult,
  type PublicAvailabilitySlot,
  type PublicLoyaltySummary,
  type RentalType,
  type StorePublicSettings,
} from '../types/pos';
import {
  buildLineTicketMessage,
  buildLineUrlFromMessage,
  computeCameraRentalPrice,
  computePromoDiscount,
  computeReflexRentalFee,
  computeReturnDateTime,
  computeShippingTransitDates,
  getBookingNetRentalPrice,
  isLegacyPlaceholderCameraImage,
  qualifiesOver2DaysBonus,
  sanitizePackageMap,
} from '../ui/helpers';
import {
  buildFullBackupBundle,
  clearTransientBrowserCaches,
  ensureLocalDbSeeded,
  getLocalStorageUsageStats,
  readAdminSecurityDb,
  readCamerasDb,
  readMembersDb,
  readOrdersDb,
  readPromosDb,
  readSettingsDb,
  readSlotsDb,
  restoreFullBackupFromJson,
  writeAdminSecurityDb,
  writeCamerasDb,
  writeMembersDb,
  writeOrdersDb,
  writePromosDb,
  writeSettingsDb,
  writeSlotsDb,
} from './localStorageDb';

export {
  DEFAULT_CAMERAS,
  DEFAULT_PROMOS,
  DEFAULT_REFLEX_IMAGE_URL,
  DEFAULT_RULES_LIST,
  DEFAULT_STORE_GROUP_CAMERA_IMAGE,
  DEFAULT_STORE_SETTINGS,
  HERO_IMAGE_PATH,
  PICKUP_MAP_IMAGE_PATH,
  POSTER_IMAGE_PATH,
};

// Ephemeral in-memory session states (never written to public customer storage)
let adminSessionUnlocked = false;
const activeReceiptTokens = new Map<string, string>(); // bookingId -> one-time token

export function setAdminSessionUnlocked(unlocked: boolean): void {
  adminSessionUnlocked = Boolean(unlocked);
}

export function isAdminSessionUnlocked(): boolean {
  return adminSessionUnlocked;
}

function assertAdminUnlocked(): void {
  if (!adminSessionUnlocked) {
    throw new Error('กรุณาปลดล็อกรหัสผ่านแอดมินก่อนเข้าถึงข้อมูล');
  }
}

export function clampStr(val: string, maxLen: number): string {
  return String(val || '').trim().slice(0, maxLen);
}

export function sanitizeId(raw: string): string {
  const cleaned = String(raw || '')
    .replace(/[^a-zA-Z0-9_\-]/g, '_')
    .slice(0, BLUEPRINT_LIMITS.idMax);
  return cleaned || `id_${Date.now()}`;
}

export function isValidImageSource(url: string): boolean {
  return (
    url.startsWith('/assets/') ||
    url.startsWith('/src/assets/') ||
    url.startsWith('data:image/') ||
    url.startsWith('https://')
  );
}

export function normalizeThaiPhone(raw: string): string {
  const digits = String(raw || '').replace(/[^0-9]/g, '');
  if (digits.startsWith('66') && digits.length === 11) {
    return `0${digits.slice(2)}`;
  }
  return digits.slice(0, BLUEPRINT_LIMITS.phoneMax);
}

export function clearTransientCachesSafe(): void {
  clearTransientBrowserCaches();
}

export async function compressImageToDataUrl(
  file: File,
  maxDim = 500,
  quality = 0.46,
  maxDataUrlLen = 78000,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const objectUrl = URL.createObjectURL(file);
    const img = new Image();
    const cleanup = () => {
      try {
        URL.revokeObjectURL(objectUrl);
      } catch {
        // Ignore revoke errors
      }
    };
    img.onerror = () => {
      cleanup();
      reject(new Error('ไม่สามารถอ่านไฟล์รูปภาพได้ กรุณาเลือกไฟล์ JPG หรือ PNG'));
    };
    img.onload = () => {
      cleanup();
      const canvas = document.createElement('canvas');
      let dim = maxDim;
      let q = quality;

      for (let attempt = 0; attempt < 5; attempt += 1) {
        let { width, height } = img;
        if (width > dim || height > dim) {
          if (width >= height) {
            height = Math.max(1, Math.round((height * dim) / width));
            width = dim;
          } else {
            width = Math.max(1, Math.round((width * dim) / height));
            height = dim;
          }
        }
        canvas.width = Math.max(1, width);
        canvas.height = Math.max(1, height);
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          reject(new Error('เบราว์เซอร์ไม่รองรับการบีบอัดรูปภาพ'));
          return;
        }
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        const out = canvas.toDataURL('image/jpeg', q);
        if (out.length <= maxDataUrlLen || attempt === 4) {
          resolve(out);
          return;
        }
        dim = Math.max(220, Math.round(dim * 0.78));
        q = Math.max(0.24, q - 0.08);
      }
    };
    img.src = objectUrl;
  });
}

// ============================================================================
// Crypto / Salted PIN Utilities (Works 100% Offline)
// ============================================================================

function randomSaltHex(byteLen = 16): string {
  const bytes = new Uint8Array(byteLen);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < byteLen; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function hashPinSalted(pin: string, salt: string): Promise<string> {
  const payload = `${salt}:${pin}:thebunny-cammy-pos-v1`;
  if (typeof crypto !== 'undefined' && crypto.subtle && typeof TextEncoder !== 'undefined') {
    const encoded = new TextEncoder().encode(payload);
    const digest = await crypto.subtle.digest('SHA-256', encoded);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }
  // Fallback deterministic mixing when subtle crypto is restricted in non-HTTPS contexts
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < payload.length; i += 1) {
    const ch = payload.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch + (i << 3);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `fb_${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

export async function hasAdminPinConfigured(): Promise<boolean> {
  return Boolean(readAdminSecurityDb()?.pinHash);
}

export async function getAdminSecuritySettings(): Promise<AdminSecuritySettings | null> {
  return readAdminSecurityDb();
}

export async function setAdminPin(pin: string, ownerEmail = ''): Promise<void> {
  const cleanPin = pin.trim();
  if (cleanPin.length < 4 || cleanPin.length > 32) {
    throw new Error('รหัสผ่านแอดมินต้องมีความยาว 4–32 ตัวอักษร');
  }
  const pinSalt = randomSaltHex(16);
  const pinHash = await hashPinSalted(cleanPin, pinSalt);
  writeAdminSecurityDb({
    pinSalt,
    pinHash,
    ownerEmail: clampStr(ownerEmail, BLUEPRINT_LIMITS.emailMax),
    updatedAt: new Date().toISOString(),
  });
}

export async function verifyAdminPin(pin: string): Promise<boolean> {
  const sec = readAdminSecurityDb();
  if (!sec) return false;
  const candidateHash = await hashPinSalted(pin.trim(), sec.pinSalt);
  return candidateHash === sec.pinHash;
}

// ============================================================================
// Privacy-Preserving Public Readers (Strict Sanitization)
// ============================================================================

export async function fetchCamerasOnce(): Promise<{ cameras: CameraItem[]; seeded: boolean }> {
  ensureLocalDbSeeded();
  const cameras = readCamerasDb();
  return { cameras, seeded: true };
}

export async function fetchPublicAvailabilitySlots(): Promise<PublicAvailabilitySlot[]> {
  ensureLocalDbSeeded();
  const slots = readSlotsDb();
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - 14);
  const cutoffMs = cutoff.getTime();

  return slots
    .filter((s) => {
      if (s.status === 'cancelled' || s.status === 'completed') return false;
      if (s.status === 'active') return true;
      const endMs = new Date(s.endIso).getTime();
      return Number.isNaN(endMs) || endMs >= cutoffMs;
    })
    .map((s) => ({
      id: s.id,
      cameraId: s.cameraId,
      rentalType: s.rentalType,
      dateKey: s.dateKey,
      startIso: s.startIso,
      endIso: s.endIso,
      status: s.status,
    }));
}

export async function fetchStoreSettingsOnce(): Promise<StorePublicSettings> {
  ensureLocalDbSeeded();
  return readSettingsDb();
}

export async function validatePromoCodePublic(rawCode: string): Promise<PromoValidationResult> {
  const cleanCode = clampStr(rawCode.toUpperCase(), BLUEPRINT_LIMITS.promoCodeMax);
  if (!cleanCode) {
    return { valid: false, code: '', discountAmount: 0 };
  }
  const promos = readPromosDb();
  const matched = promos.find((p) => p.isActive && p.code.toUpperCase() === cleanCode);
  if (!matched) {
    return { valid: false, code: cleanCode, discountAmount: 0 };
  }
  return {
    valid: true,
    code: matched.code,
    discountType: matched.discountType || 'fixed',
    discountAmount: matched.discountAmount,
    label: matched.label || '',
  };
}

export async function lookupLoyaltyPublicByPhone(rawPhone: string): Promise<PublicLoyaltySummary> {
  const cleanPhone = normalizeThaiPhone(rawPhone);
  if (cleanPhone.length < BLUEPRINT_LIMITS.phoneMin) {
    return {
      found: false,
      points: 0,
      stamps: 0,
      totalOrders: 0,
      tier: 'Bunny Member',
    };
  }
  const members = readMembersDb();
  const found = members.find((m) => normalizeThaiPhone(m.phone || '') === cleanPhone);
  if (!found) {
    return {
      found: false,
      points: 0,
      stamps: 0,
      totalOrders: 0,
      tier: 'Bunny Member',
    };
  }
  return {
    found: true,
    points: Math.max(0, found.points || 0),
    stamps: Math.max(0, found.stamps || 0),
    totalOrders: Math.max(0, found.totalOrders || 0),
    tier: found.tier || 'Bunny Member',
  };
}

// ============================================================================
// Schedule Overlap / Double-Booking Protection
// ============================================================================

function findCameraByIdOrThrow(cameraId: string, cameras: CameraItem[]): CameraItem {
  const cam = cameras.find((c) => c.id === cameraId);
  if (!cam) {
    throw new Error('ไม่พบรุ่นกล้องที่เลือกในระบบ');
  }
  return cam;
}

export function assertNoSlotOverlap(params: {
  cameraId: string;
  startIso: string;
  endIso: string;
  slots: AvailabilitySlot[];
  cameras: CameraItem[];
  excludeSlotIds?: string[];
  excludeBookingId?: string;
}): void {
  const cam = findCameraByIdOrThrow(params.cameraId, params.cameras);
  if (!cam.isActive || cam.totalUnits <= 0) {
    throw new Error(`กล้อง ${cam.name} ปิดรับจองชั่วคราวหรือไม่มีเครื่องพร้อมปล่อยเช่า`);
  }

  const reqStart = new Date(params.startIso).getTime();
  const reqEnd = new Date(params.endIso).getTime();
  if (Number.isNaN(reqStart) || Number.isNaN(reqEnd) || reqEnd <= reqStart) {
    throw new Error('ช่วงวัน-เวลารับและคืนกล้องไม่ถูกต้อง กรุณาตรวจสอบอีกครั้ง');
  }

  const excludedSlots = new Set(params.excludeSlotIds || []);
  let overlappingCount = 0;

  for (const s of params.slots) {
    if (s.cameraId !== params.cameraId) continue;
    if (s.status === 'cancelled' || s.status === 'completed') continue;
    if (excludedSlots.has(s.id)) continue;
    if (params.excludeBookingId && s.bookingId === params.excludeBookingId) continue;

    const sStart = new Date(s.startIso).getTime();
    const sEnd = new Date(s.endIso).getTime();
    if (Number.isNaN(sStart) || Number.isNaN(sEnd)) continue;

    if (s.status === 'active' && sStart < reqEnd) {
      overlappingCount += 1;
      continue;
    }

    if (sStart < reqEnd && sEnd > reqStart) {
      overlappingCount += 1;
    }
  }

  if (overlappingCount >= cam.totalUnits) {
    throw new Error(
      `ช่วงวันและเวลาที่เลือก (${params.startIso.slice(0, 10)} ${params.startIso.slice(11, 16)}–${params.endIso.slice(11, 16)}) ของรุ่น ${cam.name} คิวเต็มหรือซ้อนกับคิวอื่นแล้ว ไม่สามารถจองซ้ำได้ค่ะ`,
    );
  }
}

// ============================================================================
// Tier & Loyalty Helpers
// ============================================================================

function computeMemberTier(totalSpent: number): MemberTier {
  if (totalSpent >= 5000) return 'Black Studio';
  if (totalSpent >= 1500) return 'Pink VIP';
  return 'Bunny Member';
}

function buildSanitizedReceiptTicket(
  order: BookingOrder,
  receiptToken: string,
  settings: StorePublicSettings,
): CustomerReceiptTicket {
  const lineMsg = buildLineTicketMessage(order, settings);
  return {
    id: order.id,
    receiptToken,
    cameraId: order.cameraId,
    cameraName: order.cameraName,
    rentalType: order.rentalType,
    dateKey: order.dateKey,
    startIso: order.startIso,
    endIso: order.endIso,
    durationCount: order.durationCount,
    extraBatteries: order.extraBatteries,
    rentReflex: Boolean(order.rentReflex),
    reflexFee: order.reflexFee ?? 0,
    freeKeychainGift: Boolean(order.freeKeychainGift),
    handoffMethod: order.handoffMethod || 'pending',
    shippingFee: order.shippingFee ?? 0,
    subtotal: order.subtotal,
    discountAmount: order.discountAmount,
    totalPrice: order.totalPrice,
    depositAmount: order.depositAmount,
    depositIncludedInTotal: Boolean(order.depositIncludedInTotal),
    status: order.status,
    pickupPhotoUrl: order.pickupPhotoUrl,
    returnPhotoUrl: order.returnPhotoUrl,
    lineTicketMessage: lineMsg,
    lineTicketUrl: buildLineUrlFromMessage(settings.lineId, lineMsg),
    createdAtIso: typeof order.createdAt === 'string' ? order.createdAt : new Date().toISOString(),
  };
}

// ============================================================================
// Customer Booking & Write-Only Condition Photo Submission
// ============================================================================

export interface CreateBookingInput {
  cameraId: string;
  customerName: string;
  phone: string;
  guardianPhone: string;
  customerAddress: string;
  socialHandle: string;
  facebookHandle: string;
  rentalType: RentalType;
  dateKey: string;
  startHour: number;
  startMinute?: number;
  durationCount: number;
  extraBatteries: number;
  rentReflex?: boolean;
  handoffMethod: HandoffMethod;
  pointsToRedeem: number;
  useFreeSixth?: boolean;
  promoCode?: string;
  lineContacted: boolean;
  socialVerifiedAccepted: boolean;
  damageLiabilityAccepted: boolean;
  rulesAccepted: boolean;
  pdpaConsentAccepted: boolean;
  idCardImage: string;
  selfieWithIdImage: string;
  paymentSlipImage: string;
}

export async function createBookingOrder(input: CreateBookingInput): Promise<CustomerReceiptTicket> {
  ensureLocalDbSeeded();

  const cameras = readCamerasDb();
  const slots = readSlotsDb();
  const orders = readOrdersDb();
  const members = readMembersDb();
  const promos = readPromosDb();
  const settings = readSettingsDb();

  const cam = findCameraByIdOrThrow(input.cameraId, cameras);
  if (!DATE_KEY_PATTERN.test(input.dateKey)) {
    throw new Error('รูปแบบวันที่เช่าไม่ถูกต้อง');
  }

  const cleanPhone = normalizeThaiPhone(input.phone);
  const cleanGuardian = normalizeThaiPhone(input.guardianPhone);
  if (cleanPhone.length < BLUEPRINT_LIMITS.phoneMin) {
    throw new Error('กรุณากรอกเบอร์โทรผู้เช่าให้ถูกต้อง (8 หลักขึ้นไป)');
  }
  if (cleanGuardian.length < BLUEPRINT_LIMITS.phoneMin) {
    throw new Error('กรุณากรอกเบอร์ผู้ปกครองให้ถูกต้อง (8 หลักขึ้นไป)');
  }
  if (!input.customerName.trim()) {
    throw new Error('กรุณากรอกชื่อ-นามสกุลผู้เช่า');
  }
  if (!input.socialHandle.trim() || !input.facebookHandle.trim()) {
    throw new Error('กรุณากรอกชื่อบัญชี IG และ Facebook จริง');
  }
  if (!input.damageLiabilityAccepted || !input.rulesAccepted || !input.pdpaConsentAccepted || !input.socialVerifiedAccepted) {
    throw new Error('กรุณายอมรับเงื่อนไขการเช่า ความรับผิดชอบความเสียหาย และนโยบาย PDPA ให้ครบถ้วน');
  }
  if (!isValidImageSource(input.idCardImage) || !isValidImageSource(input.selfieWithIdImage) || !isValidImageSource(input.paymentSlipImage)) {
    throw new Error('กรุณาอัปโหลดรูปบัตรประชาชน รูปคู่บัตร และสลิปโอนเงินให้ครบทั้ง 3 รูป');
  }

  const durationCount = Math.max(1, Math.min(BLUEPRINT_LIMITS.durationMax, Math.round(input.durationCount)));
  const extraBatteries = Math.max(0, Math.min(BLUEPRINT_LIMITS.extraBatteriesMax, Math.round(input.extraBatteries)));
  if (extraBatteries > Math.max(0, cam.batteriesAvailable - 1)) {
    throw new Error('แบตเตอรี่เสริมไม่เพียงพอสำหรับจำนวนที่เลือก');
  }

  const dt = computeReturnDateTime(
    input.dateKey,
    input.startHour,
    input.rentalType,
    durationCount,
    input.startMinute ?? 0,
  );

  const isShipping = input.handoffMethod === 'shipping';
  const transit = isShipping ? computeShippingTransitDates(input.dateKey, dt.returnDateKey) : null;
  const queueStartIso = transit ? transit.queueStartIso : dt.startIso;
  const queueEndIso = transit ? transit.queueEndIso : dt.endIso;

  // Strict double-booking check BEFORE creating order
  assertNoSlotOverlap({
    cameraId: cam.id,
    startIso: queueStartIso,
    endIso: queueEndIso,
    slots,
    cameras,
  });

  // Lookup existing member by phone internally (never exposed back to customer DOM)
  let memberIdx = members.findIndex((m) => normalizeThaiPhone(m.phone || '') === cleanPhone);
  let member = memberIdx >= 0 ? { ...members[memberIdx] } : null;

  const baseRentalPrice = computeCameraRentalPrice(cam, input.rentalType, durationCount);
  const batteryFee = extraBatteries * 50;
  const over2DaysBonus = qualifiesOver2DaysBonus(input.rentalType, durationCount);
  const rentReflex = over2DaysBonus || Boolean(input.rentReflex);
  const reflexFee = computeReflexRentalFee(rentReflex, input.rentalType, durationCount);
  const freeKeychainGift = over2DaysBonus;
  const shippingFee = isShipping ? Math.max(0, settings.provincialShippingFee ?? 85) : 0;
  const rentalSubtotal = baseRentalPrice + batteryFee + reflexFee + shippingFee;

  // Validate Free 6th rental reward
  const stampsRequired = Math.max(1, settings.stampsForFreeRental ?? 5);
  const canUseFreeSixth = Boolean(
    input.useFreeSixth && member && (member.stamps || 0) >= stampsRequired && input.rentalType === 'daily' && durationCount === 1,
  );
  const freeSixthDiscount = canUseFreeSixth ? baseRentalPrice : 0;

  // Validate points redemption (1 point = pointValueThb)
  const pointValueThb = Math.max(1, settings.pointValueThb ?? 270);
  const availablePoints = member ? Math.max(0, member.points || 0) : 0;
  const requestedPts = Math.max(0, Math.min(availablePoints, Math.round(input.pointsToRedeem || 0)));
  const remainingAfterSixth = Math.max(0, rentalSubtotal - freeSixthDiscount);
  const maxUsablePts = Math.min(requestedPts, Math.floor(remainingAfterSixth / pointValueThb));
  const pointsDiscount = maxUsablePts * pointValueThb;

  // Validate promo code
  let promoDiscount = 0;
  let appliedPromoCode = '';
  if (input.promoCode && input.promoCode.trim()) {
    const cleanCode = clampStr(input.promoCode.toUpperCase(), BLUEPRINT_LIMITS.promoCodeMax);
    const matchedPromo = promos.find((p) => p.isActive && p.code.toUpperCase() === cleanCode);
    if (matchedPromo) {
      const rem = Math.max(0, rentalSubtotal - freeSixthDiscount - pointsDiscount);
      promoDiscount = computePromoDiscount(matchedPromo, rem);
      appliedPromoCode = matchedPromo.code;
    }
  }

  const totalDiscount = Math.min(rentalSubtotal, freeSixthDiscount + pointsDiscount + promoDiscount);
  const depositAmount = Math.max(0, cam.depositAmount ?? settings.bookingDepositAmount ?? 100);
  const totalPrice = Math.max(0, rentalSubtotal - totalDiscount) + depositAmount;

  const bookingId = `bk_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const slotId = `slot_${bookingId}`;
  const nowIso = new Date().toISOString();
  const pointsEarned = input.rentalType === 'daily' ? Math.max(1, settings.dailyPointsEarned ?? 1) : 0;
  const customerUid = member?.uid || `guest_${cleanPhone}`;

  const order: BookingOrder = {
    id: bookingId,
    customerUid,
    customerEmail: '',
    customerName: clampStr(input.customerName, BLUEPRINT_LIMITS.nameMax),
    phone: cleanPhone,
    customerAddress: clampStr(input.customerAddress || '', BLUEPRINT_LIMITS.customerAddressMax),
    guardianPhone: cleanGuardian,
    socialPlatform: 'IG',
    socialHandle: clampStr(input.socialHandle, BLUEPRINT_LIMITS.socialHandleMax),
    facebookHandle: clampStr(input.facebookHandle, BLUEPRINT_LIMITS.socialHandleMax),
    lineContacted: Boolean(input.lineContacted),
    cameraId: cam.id,
    cameraName: cam.name,
    rentalType: input.rentalType,
    dateKey: input.dateKey,
    startIso: dt.startIso,
    endIso: dt.endIso,
    durationCount,
    extraBatteries,
    rentReflex,
    reflexFee,
    freeKeychainGift,
    pointsRedeemed: maxUsablePts,
    promoCode: appliedPromoCode,
    usedFreeSixth: canUseFreeSixth,
    handoffMethod: input.handoffMethod,
    shippingFee,
    deliveryStatus: 'preparing',
    rulesAccepted: true,
    damageLiabilityAccepted: true,
    socialVerifiedAccepted: true,
    pdpaConsentAccepted: true,
    subtotal: rentalSubtotal,
    discountAmount: totalDiscount,
    totalPrice,
    depositAmount,
    depositIncludedInTotal: true,
    depositPaid: false,
    depositStatus: 'pending_verify',
    idCardImage: input.idCardImage,
    selfieWithIdImage: input.selfieWithIdImage,
    paymentSlipImage: input.paymentSlipImage,
    status: 'pending',
    pointsEarned,
    pointsAwarded: false,
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  const slot: AvailabilitySlot = {
    id: slotId,
    cameraId: cam.id,
    cameraName: cam.name,
    bookingId,
    rentalType: input.rentalType,
    dateKey: input.dateKey,
    startIso: queueStartIso,
    endIso: queueEndIso,
    status: 'reserved',
    customerUid,
    createdAt: nowIso,
  };

  // Update member profile (deduct redeemed points/free 6th immediately; award earned points on completion or keep tracked)
  const netRevenue = getBookingNetRentalPrice(order);
  if (!member) {
    member = {
      uid: customerUid,
      displayName: order.customerName,
      email: '',
      phone: cleanPhone,
      socialHandle: order.socialHandle,
      points: 0,
      stamps: 0,
      totalOrders: 1,
      totalSpent: netRevenue,
      tier: computeMemberTier(netRevenue),
      updatedAt: nowIso,
    };
    members.unshift(member);
  } else {
    member.displayName = order.customerName || member.displayName;
    member.socialHandle = order.socialHandle || member.socialHandle;
    member.points = Math.max(0, (member.points || 0) - maxUsablePts);
    if (canUseFreeSixth) {
      member.stamps = Math.max(0, (member.stamps || 0) - stampsRequired);
    }
    member.totalOrders = (member.totalOrders || 0) + 1;
    member.totalSpent = (member.totalSpent || 0) + netRevenue;
    member.tier = computeMemberTier(member.totalSpent);
    member.updatedAt = nowIso;
    members[memberIdx] = member;
  }

  // Persist atomically (write orders first since it contains images & is most likely to hit quota)
  const nextOrders = [order, ...orders];
  const nextSlots = [slot, ...slots];
  writeOrdersDb(nextOrders);
  writeSlotsDb(nextSlots);
  writeMembersDb(members);

  const receiptToken = randomSaltHex(12);
  activeReceiptTokens.set(bookingId, receiptToken);

  return buildSanitizedReceiptTicket(order, receiptToken, settings);
}

export async function updateReceiptHandoffCustomer(
  bookingId: string,
  receiptToken: string,
  method: HandoffMethod,
): Promise<CustomerReceiptTicket> {
  const expected = activeReceiptTokens.get(bookingId);
  if (!expected || expected !== receiptToken) {
    throw new Error('เซสชันตั๋วหมดอายุ กรุณาติดต่อร้านทาง LINE @960njzha เพื่อเปลี่ยนวิธีรับ-ส่ง');
  }
  const orders = readOrdersDb();
  const slots = readSlotsDb();
  const cameras = readCamerasDb();
  const settings = readSettingsDb();

  const idx = orders.findIndex((o) => o.id === bookingId);
  if (idx < 0) throw new Error('ไม่พบคำสั่งจองนี้ในระบบ');

  const current = { ...orders[idx] };
  const wasShipping = current.handoffMethod === 'shipping';
  const nowShipping = method === 'shipping';
  const feeAmount = Math.max(0, settings.provincialShippingFee ?? 85);

  if (!wasShipping && nowShipping) {
    current.shippingFee = feeAmount;
    current.subtotal += feeAmount;
    current.totalPrice += feeAmount;
  } else if (wasShipping && !nowShipping) {
    const oldFee = current.shippingFee ?? feeAmount;
    current.shippingFee = 0;
    current.subtotal = Math.max(0, current.subtotal - oldFee);
    current.totalPrice = Math.max(0, current.totalPrice - oldFee);
  }
  current.handoffMethod = method;
  current.updatedAt = new Date().toISOString();

  // Update slot boundaries if shipping transit changed
  const slotIdx = slots.findIndex((s) => s.bookingId === bookingId);
  if (slotIdx >= 0) {
    const dt = {
      startIso: current.startIso,
      endIso: current.endIso,
      returnDateKey: current.endIso.slice(0, 10),
    };
    const transit = nowShipping ? computeShippingTransitDates(current.dateKey, dt.returnDateKey) : null;
    const nextStart = transit ? transit.queueStartIso : current.startIso;
    const nextEnd = transit ? transit.queueEndIso : current.endIso;
    assertNoSlotOverlap({
      cameraId: current.cameraId,
      startIso: nextStart,
      endIso: nextEnd,
      slots,
      cameras,
      excludeSlotIds: [slots[slotIdx].id],
      excludeBookingId: bookingId,
    });
    slots[slotIdx] = {
      ...slots[slotIdx],
      startIso: nextStart,
      endIso: nextEnd,
    };
    writeSlotsDb(slots);
  }

  orders[idx] = current;
  writeOrdersDb(orders);
  return buildSanitizedReceiptTicket(current, receiptToken, settings);
}

export async function uploadReceiptConditionPhotoCustomer(
  bookingId: string,
  receiptToken: string,
  kind: 'pickup' | 'return',
  dataUrl: string,
): Promise<CustomerReceiptTicket> {
  const expected = activeReceiptTokens.get(bookingId);
  if (!expected || expected !== receiptToken) {
    throw new Error('กรุณาใช้ฟอร์มกรอก "รหัสตั๋ว + เบอร์โทรผู้จอง" ด้านล่างเพื่อแนบรูปสภาพกล้องค่ะ');
  }
  if (!isValidImageSource(dataUrl)) {
    throw new Error('ไฟล์รูปภาพไม่ถูกต้อง');
  }
  const orders = readOrdersDb();
  const settings = readSettingsDb();
  const idx = orders.findIndex((o) => o.id === bookingId);
  if (idx < 0) throw new Error('ไม่พบคำสั่งจองนี้ในระบบ');

  const nowIso = new Date().toISOString();
  const next = { ...orders[idx], updatedAt: nowIso };
  if (kind === 'pickup') {
    next.pickupPhotoUrl = dataUrl;
    next.pickupPhotoAt = nowIso;
  } else {
    next.returnPhotoUrl = dataUrl;
    next.returnPhotoAt = nowIso;
  }
  orders[idx] = next;
  writeOrdersDb(orders);
  return buildSanitizedReceiptTicket(next, receiptToken, settings);
}

/**
 * Write-only condition photo upload verified by BOTH Ticket ID and Customer Phone.
 * Strictly NEVER returns customer name, phone, address, or booking PII.
 */
export async function submitConditionPhotoByTicketAndPhone(
  rawTicketId: string,
  rawPhone: string,
  kind: 'pickup' | 'return',
  dataUrl: string,
): Promise<{
  ok: true;
  kind: 'pickup' | 'return';
  hasPickupPhoto: boolean;
  hasReturnPhoto: boolean;
}> {
  const cleanTicket = rawTicketId.trim().replace(/^#/, '').toLowerCase();
  const cleanPhone = normalizeThaiPhone(rawPhone);
  if (!cleanTicket || cleanPhone.length < BLUEPRINT_LIMITS.phoneMin) {
    throw new Error('กรุณากรอกทั้งรหัสตั๋ว และเบอร์โทรที่ใช้จองให้ถูกต้องครบถ้วน');
  }
  if (!isValidImageSource(dataUrl)) {
    throw new Error('ไฟล์รูปภาพไม่ถูกต้อง');
  }

  const orders = readOrdersDb();
  const idx = orders.findIndex(
    (o) =>
      (o.id.toLowerCase() === cleanTicket || o.id.toLowerCase().endsWith(cleanTicket)) &&
      normalizeThaiPhone(o.phone) === cleanPhone,
  );
  if (idx < 0) {
    throw new Error('ไม่พบตั๋วที่ตรงกับรหัสและเบอร์โทรนี้ กรุณาตรวจสอบอีกครั้ง');
  }

  const nowIso = new Date().toISOString();
  const next = { ...orders[idx], updatedAt: nowIso };
  if (kind === 'pickup') {
    next.pickupPhotoUrl = dataUrl;
    next.pickupPhotoAt = nowIso;
  } else {
    next.returnPhotoUrl = dataUrl;
    next.returnPhotoAt = nowIso;
  }
  orders[idx] = next;
  writeOrdersDb(orders);

  return {
    ok: true,
    kind,
    hasPickupPhoto: Boolean(next.pickupPhotoUrl),
    hasReturnPhoto: Boolean(next.returnPhotoUrl),
  };
}

// ============================================================================
// Admin-Gated Readers & Mutations (Protected by Admin Password Gate)
// ============================================================================

export async function fetchBookingsPageAdmin(): Promise<{
  orders: BookingOrder[];
  lastDoc: null;
  hasMore: boolean;
}> {
  assertAdminUnlocked();
  const orders = readOrdersDb().sort((a, b) => {
    const tA = String(a.createdAt || '');
    const tB = String(b.createdAt || '');
    return tB.localeCompare(tA);
  });
  return { orders, lastDoc: null, hasMore: false };
}

export async function fetchAllSlotsAdmin(): Promise<AvailabilitySlot[]> {
  assertAdminUnlocked();
  return readSlotsDb();
}

export async function fetchMembersPageAdmin(): Promise<{
  members: MemberProfile[];
  lastDoc: null;
  hasMore: boolean;
}> {
  assertAdminUnlocked();
  const members = readMembersDb().sort((a, b) => (b.totalSpent || 0) - (a.totalSpent || 0));
  return { members, lastDoc: null, hasMore: false };
}

export async function fetchPromosAdmin(): Promise<PromoCode[]> {
  assertAdminUnlocked();
  return readPromosDb();
}

export async function uploadBookingConditionPhotoAdmin(
  orderId: string,
  kind: 'pickup' | 'return',
  dataUrl: string,
): Promise<void> {
  assertAdminUnlocked();
  if (!isValidImageSource(dataUrl)) {
    throw new Error('ไฟล์รูปภาพไม่ถูกต้อง');
  }
  const orders = readOrdersDb();
  const idx = orders.findIndex((o) => o.id === orderId);
  if (idx < 0) throw new Error('ไม่พบออเดอร์ที่ต้องการอัปเดต');

  const nowIso = new Date().toISOString();
  const next = { ...orders[idx], updatedAt: nowIso };
  if (kind === 'pickup') {
    next.pickupPhotoUrl = dataUrl;
    next.pickupPhotoAt = nowIso;
  } else {
    next.returnPhotoUrl = dataUrl;
    next.returnPhotoAt = nowIso;
  }
  orders[idx] = next;
  writeOrdersDb(orders);
}

export async function saveCameraAdmin(cam: CameraItem): Promise<void> {
  assertAdminUnlocked();
  if (!ID_PATTERN.test(cam.id)) {
    throw new Error('รหัสกล้อง (ID) ต้องเป็นตัวอักษรภาษาอังกฤษ ตัวเลข _ หรือ - เท่านั้น');
  }
  const cameras = readCamerasDb();
  const cleaned: CameraItem = {
    ...cam,
    name: clampStr(cam.name, BLUEPRINT_LIMITS.nameMax),
    brand: clampStr(cam.brand, BLUEPRINT_LIMITS.brandMax),
    description: clampStr(cam.description, BLUEPRINT_LIMITS.descriptionMax),
    specs: clampStr(cam.specs, BLUEPRINT_LIMITS.specsMax),
    toneNote: clampStr(cam.toneNote || '', BLUEPRINT_LIMITS.toneNoteMax),
    toneImages: (cam.toneImages || []).slice(0, BLUEPRINT_LIMITS.toneImagesMaxCount),
    hourlyPackages: sanitizePackageMap(cam.hourlyPackages),
    dailyPackages: sanitizePackageMap(cam.dailyPackages),
    updatedAt: new Date().toISOString(),
  };

  const idx = cameras.findIndex((c) => c.id === cleaned.id);
  if (idx >= 0) {
    cameras[idx] = cleaned;
  } else {
    cameras.push(cleaned);
  }
  writeCamerasDb(cameras);
}

export async function deleteCameraAdmin(cameraId: string): Promise<void> {
  assertAdminUnlocked();
  const cameras = readCamerasDb().filter((c) => c.id !== cameraId);
  if (cameras.length === 0) {
    throw new Error('ไม่สามารถลบกล้องรุ่นสุดท้ายได้ ต้องมีกล้องอย่างน้อย 1 รุ่นในระบบ');
  }
  writeCamerasDb(cameras);
}

export async function syncPosterCatalogAdmin(): Promise<{ updated: number; created: number }> {
  assertAdminUnlocked();
  const existing = readCamerasDb();
  const map = new Map(existing.map((c) => [c.id, c]));
  let updated = 0;
  let created = 0;

  for (const def of DEFAULT_CAMERAS) {
    const prev = map.get(def.id);
    if (prev) {
      map.set(def.id, {
        ...prev,
        name: def.name,
        brand: def.brand,
        category: def.category,
        description: def.description,
        specs: def.specs,
        toneNote: prev.toneNote || def.toneNote,
        hourlyRate: def.hourlyRate,
        dailyRate: def.dailyRate,
        hourlyPackages: def.hourlyPackages ? { ...def.hourlyPackages } : prev.hourlyPackages,
        dailyPackages: def.dailyPackages ? { ...def.dailyPackages } : prev.dailyPackages,
        depositAmount: def.depositAmount,
        isActive: true,
        updatedAt: new Date().toISOString(),
      });
      updated += 1;
    } else {
      map.set(def.id, { ...def, updatedAt: new Date().toISOString() });
      created += 1;
    }
  }

  writeCamerasDb(Array.from(map.values()));
  return { updated, created };
}

export async function clearAllCameraImagesAdmin(): Promise<number> {
  assertAdminUnlocked();
  const cameras = readCamerasDb();
  let count = 0;
  const next = cameras.map((c) => {
    const hadImg = Boolean(c.imageUrl && !isLegacyPlaceholderCameraImage(c.imageUrl));
    if (hadImg) count += 1;
    return { ...c, imageUrl: '', updatedAt: new Date().toISOString() };
  });
  writeCamerasDb(next);
  return count;
}

export async function confirmBookingDepositAdmin(orderId: string): Promise<void> {
  assertAdminUnlocked();
  const orders = readOrdersDb();
  const idx = orders.findIndex((o) => o.id === orderId);
  if (idx < 0) throw new Error('ไม่พบออเดอร์');
  const nowIso = new Date().toISOString();
  orders[idx] = {
    ...orders[idx],
    depositPaid: true,
    depositStatus: 'paid_held',
    depositPaidAt: nowIso,
    status: orders[idx].status === 'pending' ? 'confirmed' : orders[idx].status,
    updatedAt: nowIso,
  };
  writeOrdersDb(orders);
}

export async function updateBookingStatusAdmin(
  orderId: string,
  nextStatus: BookingStatus,
  adminNote?: string,
): Promise<void> {
  assertAdminUnlocked();
  const orders = readOrdersDb();
  const slots = readSlotsDb();
  const members = readMembersDb();
  const cameras = readCamerasDb();
  const settings = readSettingsDb();

  const idx = orders.findIndex((o) => o.id === orderId);
  if (idx < 0) throw new Error('ไม่พบออเดอร์');

  const order = { ...orders[idx] };
  const prevStatus = order.status;
  const nowIso = new Date().toISOString();

  order.status = nextStatus;
  if (adminNote !== undefined) {
    order.adminNote = clampStr(adminNote, BLUEPRINT_LIMITS.adminNoteMax);
  }
  if (nextStatus === 'confirmed' || nextStatus === 'active') {
    order.depositPaid = true;
    if (order.depositStatus === 'pending_verify' || !order.depositStatus) {
      order.depositStatus = 'paid_held';
      order.depositPaidAt = order.depositPaidAt || nowIso;
    }
  }
  if (nextStatus === 'returned') {
    order.depositPaid = true;
    order.depositStatus = 'refunded';
    order.depositRefundedAt = nowIso;
  }

  // Award points & stamp when returned for the first time
  if (nextStatus === 'returned' && !order.pointsAwarded) {
    const memberIdx = members.findIndex(
      (m) => m.uid === order.customerUid || normalizeThaiPhone(m.phone || '') === normalizeThaiPhone(order.phone),
    );
    const earnedPts = order.rentalType === 'daily' ? Math.max(1, order.pointsEarned || settings.dailyPointsEarned || 1) : 0;
    const earnedStamps = 1;
    if (memberIdx >= 0) {
      const m = { ...members[memberIdx] };
      m.points = (m.points || 0) + earnedPts;
      m.stamps = (m.stamps || 0) + earnedStamps;
      m.updatedAt = nowIso;
      members[memberIdx] = m;
    }
    order.pointsAwarded = true;
  }

  // Sync camera battery / available units conservatively when activating/returning
  const camIdx = cameras.findIndex((c) => c.id === order.cameraId);
  if (camIdx >= 0) {
    const cam = { ...cameras[camIdx] };
    const battUsed = 1 + Math.max(0, order.extraBatteries || 0);
    if (nextStatus === 'active' && prevStatus !== 'active') {
      cam.availableUnits = Math.max(0, cam.availableUnits - 1);
      cam.batteriesAvailable = Math.max(0, cam.batteriesAvailable - battUsed);
    } else if ((nextStatus === 'returned' || nextStatus === 'cancelled') && prevStatus === 'active') {
      cam.availableUnits = Math.min(cam.totalUnits, cam.availableUnits + 1);
      cam.batteriesAvailable = Math.min(cam.batteriesTotal, cam.batteriesAvailable + battUsed);
    }
    cam.updatedAt = nowIso;
    cameras[camIdx] = cam;
  }

  // Sync slot status
  const slotStatus: AvailabilitySlot['status'] =
    nextStatus === 'active'
      ? 'active'
      : nextStatus === 'returned'
        ? 'completed'
        : nextStatus === 'cancelled'
          ? 'cancelled'
          : 'reserved';

  const updatedSlots = slots.map((s) => (s.bookingId === orderId ? { ...s, status: slotStatus } : s));
  order.updatedAt = nowIso;
  orders[idx] = order;

  writeOrdersDb(orders);
  writeSlotsDb(updatedSlots);
  writeMembersDb(members);
  writeCamerasDb(cameras);
}

export async function completeInspectionRefundAndDeleteAdmin(orderId: string): Promise<void> {
  assertAdminUnlocked();
  const orders = readOrdersDb();
  const idx = orders.findIndex((o) => o.id === orderId);
  if (idx < 0) throw new Error('ไม่พบออเดอร์ที่ต้องการปิดงาน');

  // Award points & restore stock first if not yet marked returned
  if (orders[idx].status !== 'returned') {
    await updateBookingStatusAdmin(orderId, 'returned', 'เช็กกล้องเรียบร้อย · คืนมัดจำ ฿100 และจบงานแล้ว');
  }

  const refreshedOrders = readOrdersDb().filter((o) => o.id !== orderId);
  const refreshedSlots = readSlotsDb().filter((s) => s.bookingId !== orderId);
  activeReceiptTokens.delete(orderId);
  writeOrdersDb(refreshedOrders);
  writeSlotsDb(refreshedSlots);
}

export async function updateBookingTrackingAdmin(
  orderId: string,
  data: {
    handoffMethod: HandoffMethod;
    deliveryStatus: DeliveryStatus;
    courierName: string;
    trackingNumber: string;
    grabTrackingUrl: string;
  },
): Promise<void> {
  assertAdminUnlocked();
  const orders = readOrdersDb();
  const idx = orders.findIndex((o) => o.id === orderId);
  if (idx < 0) throw new Error('ไม่พบออเดอร์ที่ต้องการบันทึกเลขพัสดุ');

  orders[idx] = {
    ...orders[idx],
    handoffMethod: data.handoffMethod,
    deliveryStatus: data.deliveryStatus,
    courierName: clampStr(data.courierName, BLUEPRINT_LIMITS.courierNameMax),
    trackingNumber: clampStr(data.trackingNumber, BLUEPRINT_LIMITS.trackingNumberMax),
    grabTrackingUrl: clampStr(data.grabTrackingUrl, BLUEPRINT_LIMITS.grabTrackingUrlMax),
    updatedAt: new Date().toISOString(),
  };
  writeOrdersDb(orders);
}

export async function savePromoAdmin(promo: PromoCode): Promise<void> {
  assertAdminUnlocked();
  const cleanCode = clampStr(promo.code.toUpperCase(), BLUEPRINT_LIMITS.promoCodeMax);
  if (!cleanCode) {
    throw new Error('กรุณากรอกรหัสโค้ดส่วนลด');
  }
  const promos = readPromosDb();
  const nextPromo: PromoCode = {
    id: sanitizeId(promo.id || `promo_${cleanCode.toLowerCase()}`),
    code: cleanCode,
    discountType: promo.discountType === 'percent' ? 'percent' : 'fixed',
    discountAmount: Math.max(0, Math.round(promo.discountAmount)),
    label: clampStr(promo.label || '', BLUEPRINT_LIMITS.promoLabelMax),
    isActive: Boolean(promo.isActive),
    updatedAt: new Date().toISOString(),
  };
  const idx = promos.findIndex((p) => p.id === nextPromo.id || p.code === nextPromo.code);
  if (idx >= 0) promos[idx] = nextPromo;
  else promos.push(nextPromo);
  writePromosDb(promos);
}

export async function deletePromoAdmin(promoId: string): Promise<void> {
  assertAdminUnlocked();
  writePromosDb(readPromosDb().filter((p) => p.id !== promoId));
}

export async function disableAllPromosAdmin(): Promise<number> {
  assertAdminUnlocked();
  const promos = readPromosDb();
  let count = 0;
  const next = promos.map((p) => {
    if (p.isActive) count += 1;
    return { ...p, isActive: false, updatedAt: new Date().toISOString() };
  });
  writePromosDb(next);
  return count;
}

export async function saveStoreSettingsAdmin(settings: StorePublicSettings): Promise<void> {
  assertAdminUnlocked();
  const cleaned: StorePublicSettings = {
    ...DEFAULT_STORE_SETTINGS,
    ...settings,
    shopName: clampStr(settings.shopName || 'thebunny cammy', BLUEPRINT_LIMITS.nameMax),
    lineId: clampStr(settings.lineId || '@960njzha', 60),
    igHandle: clampStr(settings.igHandle || '@thebunny.cammy', 60),
    pickupLocation: clampStr(settings.pickupLocation || '', BLUEPRINT_LIMITS.pickupAddressMax),
    pickupAddress: clampStr(settings.pickupAddress || '', BLUEPRINT_LIMITS.pickupAddressMax),
    blueprintNote: clampStr(settings.blueprintNote || '', BLUEPRINT_LIMITS.blueprintNoteMax),
    rulesText: clampStr(settings.rulesText || DEFAULT_RULES_LIST.join('\n'), BLUEPRINT_LIMITS.rulesTextMax),
    updatedAt: new Date().toISOString(),
  };
  writeSettingsDb(cleaned);
}

export async function upsertReturningCustomerAdmin(input: {
  displayName: string;
  phone: string;
  socialHandle: string;
  stamps: number;
  points: number;
  tier: MemberTier;
}): Promise<MemberProfile> {
  assertAdminUnlocked();
  const cleanPhone = normalizeThaiPhone(input.phone);
  if (cleanPhone.length < BLUEPRINT_LIMITS.phoneMin) {
    throw new Error('กรุณากรอกเบอร์โทรลูกค้าให้ถูกต้อง');
  }
  const members = readMembersDb();
  const nowIso = new Date().toISOString();
  const idx = members.findIndex((m) => normalizeThaiPhone(m.phone || '') === cleanPhone);
  if (idx >= 0) {
    const updated: MemberProfile = {
      ...members[idx],
      displayName: clampStr(input.displayName, BLUEPRINT_LIMITS.nameMax) || members[idx].displayName,
      phone: cleanPhone,
      socialHandle: clampStr(input.socialHandle, BLUEPRINT_LIMITS.socialHandleMax) || members[idx].socialHandle,
      stamps: Math.max(0, Math.round(input.stamps)),
      points: Math.max(0, Math.round(input.points)),
      tier: input.tier,
      updatedAt: nowIso,
    };
    members[idx] = updated;
    writeMembersDb(members);
    return updated;
  }

  const created: MemberProfile = {
    uid: `mem_${cleanPhone}_${Date.now().toString(36)}`,
    displayName: clampStr(input.displayName, BLUEPRINT_LIMITS.nameMax) || `ลูกค้า ${cleanPhone}`,
    email: '',
    phone: cleanPhone,
    socialHandle: clampStr(input.socialHandle, BLUEPRINT_LIMITS.socialHandleMax),
    stamps: Math.max(0, Math.round(input.stamps)),
    points: Math.max(0, Math.round(input.points)),
    totalOrders: Math.max(0, Math.round(input.stamps)),
    totalSpent: 0,
    tier: input.tier,
    updatedAt: nowIso,
  };
  members.unshift(created);
  writeMembersDb(members);
  return created;
}

export async function adjustMemberPointsAdmin(uid: string, deltaPoints: number): Promise<void> {
  assertAdminUnlocked();
  const members = readMembersDb();
  const idx = members.findIndex((m) => m.uid === uid);
  if (idx < 0) throw new Error('ไม่พบข้อมูลสมาชิกรายนี้');
  members[idx] = {
    ...members[idx],
    points: Math.max(0, (members[idx].points || 0) + Math.round(deltaPoints)),
    updatedAt: new Date().toISOString(),
  };
  writeMembersDb(members);
}

export async function adjustMemberStampsAdmin(uid: string, deltaStamps: number): Promise<void> {
  assertAdminUnlocked();
  const members = readMembersDb();
  const idx = members.findIndex((m) => m.uid === uid);
  if (idx < 0) throw new Error('ไม่พบข้อมูลสมาชิกรายนี้');
  members[idx] = {
    ...members[idx],
    stamps: Math.max(0, (members[idx].stamps || 0) + Math.round(deltaStamps)),
    updatedAt: new Date().toISOString(),
  };
  writeMembersDb(members);
}

export async function createManualBookingAdmin(input: {
  cameraId: string;
  customerName: string;
  phone: string;
  socialHandle: string;
  rentalType: RentalType;
  dateKey: string;
  startHour: number;
  startMinute?: number;
  durationCount: number;
  totalPrice: number;
  extraBatteries: number;
  rentReflex: boolean;
  status: 'confirmed' | 'active';
  handoffMethod: HandoffMethod;
  adminNote?: string;
}): Promise<BookingOrder> {
  assertAdminUnlocked();
  const cameras = readCamerasDb();
  const slots = readSlotsDb();
  const orders = readOrdersDb();
  const settings = readSettingsDb();

  const cam = findCameraByIdOrThrow(input.cameraId, cameras);
  const dt = computeReturnDateTime(
    input.dateKey,
    input.startHour,
    input.rentalType,
    input.durationCount,
    input.startMinute ?? 0,
  );
  const isShipping = input.handoffMethod === 'shipping';
  const transit = isShipping ? computeShippingTransitDates(input.dateKey, dt.returnDateKey) : null;
  const queueStartIso = transit ? transit.queueStartIso : dt.startIso;
  const queueEndIso = transit ? transit.queueEndIso : dt.endIso;

  // Strict double-booking check
  assertNoSlotOverlap({
    cameraId: cam.id,
    startIso: queueStartIso,
    endIso: queueEndIso,
    slots,
    cameras,
  });

  const nowIso = new Date().toISOString();
  const bookingId = `adm_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`;
  const cleanPhone = normalizeThaiPhone(input.phone) || '0000000000';
  const shippingFee = isShipping ? Math.max(0, settings.provincialShippingFee ?? 85) : 0;
  const depositAmount = Math.max(0, cam.depositAmount ?? 100);

  const order: BookingOrder = {
    id: bookingId,
    customerUid: `manual_${cleanPhone}`,
    customerEmail: '',
    customerName: clampStr(input.customerName || 'ลูกค้าหน้าร้าน / แชท', BLUEPRINT_LIMITS.nameMax),
    phone: cleanPhone,
    socialPlatform: 'LINE',
    socialHandle: clampStr(input.socialHandle || '-', BLUEPRINT_LIMITS.socialHandleMax),
    lineContacted: true,
    cameraId: cam.id,
    cameraName: cam.name,
    rentalType: input.rentalType,
    dateKey: input.dateKey,
    startIso: dt.startIso,
    endIso: dt.endIso,
    durationCount: Math.max(1, Math.round(input.durationCount)),
    extraBatteries: Math.max(0, Math.round(input.extraBatteries)),
    rentReflex: Boolean(input.rentReflex),
    reflexFee: 0,
    freeKeychainGift: qualifiesOver2DaysBonus(input.rentalType, input.durationCount),
    isManualOfflineBooking: true,
    pointsRedeemed: 0,
    handoffMethod: input.handoffMethod,
    shippingFee,
    deliveryStatus: 'preparing',
    rulesAccepted: true,
    damageLiabilityAccepted: true,
    socialVerifiedAccepted: true,
    pdpaConsentAccepted: true,
    subtotal: Math.max(0, Math.round(input.totalPrice)),
    discountAmount: 0,
    totalPrice: Math.max(0, Math.round(input.totalPrice)) + depositAmount,
    depositAmount,
    depositIncludedInTotal: true,
    depositPaid: true,
    depositStatus: 'paid_held',
    depositPaidAt: nowIso,
    idCardImage: '',
    selfieWithIdImage: '',
    paymentSlipImage: '',
    status: input.status,
    pointsEarned: input.rentalType === 'daily' ? 1 : 0,
    pointsAwarded: false,
    adminNote: clampStr(input.adminNote || 'ลงคิวโดยแอดมิน', BLUEPRINT_LIMITS.adminNoteMax),
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  const slot: AvailabilitySlot = {
    id: `slot_${bookingId}`,
    cameraId: cam.id,
    cameraName: cam.name,
    bookingId,
    rentalType: input.rentalType,
    dateKey: input.dateKey,
    startIso: queueStartIso,
    endIso: queueEndIso,
    status: input.status === 'active' ? 'active' : 'reserved',
    customerUid: order.customerUid,
    createdAt: nowIso,
  };

  writeOrdersDb([order, ...orders]);
  writeSlotsDb([slot, ...slots]);
  return order;
}

export async function saveQueueSlotAdmin(input: {
  slotId?: string;
  cameraId: string;
  rentalType: RentalType;
  dateKey: string;
  startHour: number;
  startMinute?: number;
  durationCount: number;
  status: AvailabilitySlot['status'];
  handoffMethod?: HandoffMethod;
}): Promise<AvailabilitySlot> {
  assertAdminUnlocked();
  const cameras = readCamerasDb();
  const slots = readSlotsDb();
  const cam = findCameraByIdOrThrow(input.cameraId, cameras);

  const dt = computeReturnDateTime(
    input.dateKey,
    input.startHour,
    input.rentalType,
    input.durationCount,
    input.startMinute ?? 0,
  );
  const transit =
    input.handoffMethod === 'shipping'
      ? computeShippingTransitDates(input.dateKey, dt.returnDateKey)
      : null;
  const startIso = transit ? transit.queueStartIso : dt.startIso;
  const endIso = transit ? transit.queueEndIso : dt.endIso;

  if (input.status !== 'cancelled' && input.status !== 'completed') {
    assertNoSlotOverlap({
      cameraId: cam.id,
      startIso,
      endIso,
      slots,
      cameras,
      excludeSlotIds: input.slotId ? [input.slotId] : undefined,
    });
  }

  const slotId = input.slotId || `slot_adm_${Date.now().toString(36)}`;
  const existingIdx = slots.findIndex((s) => s.id === slotId);
  const nextSlot: AvailabilitySlot = {
    id: slotId,
    cameraId: cam.id,
    cameraName: cam.name,
    bookingId: existingIdx >= 0 ? slots[existingIdx].bookingId : `manual_${slotId}`,
    rentalType: input.rentalType,
    dateKey: input.dateKey,
    startIso,
    endIso,
    status: input.status,
    customerUid: existingIdx >= 0 ? slots[existingIdx].customerUid : 'admin',
    createdAt: existingIdx >= 0 ? slots[existingIdx].createdAt : new Date().toISOString(),
  };

  if (existingIdx >= 0) slots[existingIdx] = nextSlot;
  else slots.unshift(nextSlot);
  writeSlotsDb(slots);
  return nextSlot;
}

export async function updateOrderAndQueueAdmin(input: {
  orderId: string;
  slotId?: string;
  cameraId: string;
  customerName: string;
  phone: string;
  socialHandle: string;
  rentalType: RentalType;
  dateKey: string;
  startHour: number;
  startMinute?: number;
  durationCount: number;
  totalPrice: number;
  status: BookingStatus;
  handoffMethod: HandoffMethod;
  adminNote?: string;
}): Promise<void> {
  assertAdminUnlocked();
  const cameras = readCamerasDb();
  const slots = readSlotsDb();
  const orders = readOrdersDb();
  const cam = findCameraByIdOrThrow(input.cameraId, cameras);

  const dt = computeReturnDateTime(
    input.dateKey,
    input.startHour,
    input.rentalType,
    input.durationCount,
    input.startMinute ?? 0,
  );
  const transit =
    input.handoffMethod === 'shipping'
      ? computeShippingTransitDates(input.dateKey, dt.returnDateKey)
      : null;
  const queueStartIso = transit ? transit.queueStartIso : dt.startIso;
  const queueEndIso = transit ? transit.queueEndIso : dt.endIso;

  if (input.status !== 'cancelled' && input.status !== 'returned') {
    assertNoSlotOverlap({
      cameraId: cam.id,
      startIso: queueStartIso,
      endIso: queueEndIso,
      slots,
      cameras,
      excludeSlotIds: input.slotId ? [input.slotId] : undefined,
      excludeBookingId: input.orderId,
    });
  }

  const nowIso = new Date().toISOString();
  const orderIdx = orders.findIndex((o) => o.id === input.orderId);
  if (orderIdx >= 0) {
    orders[orderIdx] = {
      ...orders[orderIdx],
      cameraId: cam.id,
      cameraName: cam.name,
      customerName: clampStr(input.customerName, BLUEPRINT_LIMITS.nameMax),
      phone: normalizeThaiPhone(input.phone) || orders[orderIdx].phone,
      socialHandle: clampStr(input.socialHandle, BLUEPRINT_LIMITS.socialHandleMax),
      rentalType: input.rentalType,
      dateKey: input.dateKey,
      startIso: dt.startIso,
      endIso: dt.endIso,
      durationCount: Math.max(1, Math.round(input.durationCount)),
      totalPrice: Math.max(0, Math.round(input.totalPrice)),
      status: input.status,
      handoffMethod: input.handoffMethod,
      adminNote: clampStr(input.adminNote || '', BLUEPRINT_LIMITS.adminNoteMax),
      updatedAt: nowIso,
    };
    writeOrdersDb(orders);
  }

  const slotStatus: AvailabilitySlot['status'] =
    input.status === 'active'
      ? 'active'
      : input.status === 'returned'
        ? 'completed'
        : input.status === 'cancelled'
          ? 'cancelled'
          : 'reserved';

  const slotIdx = slots.findIndex(
    (s) => (input.slotId && s.id === input.slotId) || s.bookingId === input.orderId,
  );
  if (slotIdx >= 0) {
    slots[slotIdx] = {
      ...slots[slotIdx],
      cameraId: cam.id,
      cameraName: cam.name,
      rentalType: input.rentalType,
      dateKey: input.dateKey,
      startIso: queueStartIso,
      endIso: queueEndIso,
      status: slotStatus,
    };
    writeSlotsDb(slots);
  }
}

export async function deleteQueueSlotAdmin(slotId: string): Promise<void> {
  assertAdminUnlocked();
  const slots = readSlotsDb();
  writeSlotsDb(slots.filter((s) => s.id !== slotId));
}

// ============================================================================
// Admin Export / Import JSON & Storage Telemetry
// ============================================================================

export function exportBackupAdmin(): BunnyBackupBundleV1 {
  assertAdminUnlocked();
  return buildFullBackupBundle();
}

export function importBackupAdmin(rawJsonText: string): {
  camerasCount: number;
  slotsCount: number;
  ordersCount: number;
  membersCount: number;
} {
  assertAdminUnlocked();
  return restoreFullBackupFromJson(rawJsonText);
}

export function getStorageStatsAdmin(): LocalStorageUsageStats {
  assertAdminUnlocked();
  return getLocalStorageUsageStats();
}
