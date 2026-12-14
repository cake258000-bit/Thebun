import * as THREE from 'three';
import * as xb from 'xrblocks';
import type { CameraItem } from '../types/pos';
import { escapeHtml, getCameraRateSummary, showToast } from '../ui/helpers';

class BunnyCameraStageScript extends xb.Script {
  private cameraRig = new THREE.Group();
  private bodyMat?: THREE.MeshStandardMaterial;
  private accentMat?: THREE.MeshStandardMaterial;
  private infoCard?: xb.UICard;
  private titleText?: xb.UIText;
  private specText?: xb.UIText;
  private priceText?: xb.UIText;
  private statusText?: xb.UIText;
  private isDragging = false;
  private lastPointerX = 0;
  private targetRotationY = 0.35;
  private autoSpin = true;

  init() {
    this.add(new THREE.HemisphereLight(0xffd6e7, 0x18131a, 2.2));

    const keyLight = new THREE.DirectionalLight(0xffffff, 2.4);
    keyLight.position.set(1.5, 2.5, 2.2);
    this.add(keyLight);

    const pinkRim = new THREE.PointLight(0xff4d8d, 3.2, 6);
    pinkRim.position.set(-1.3, 1.4, -1.0);
    this.add(pinkRim);

    this.buildProceduralCamera();
    this.cameraRig.position.set(0, 1.38, -0.95);
    this.add(this.cameraRig);

    this.buildSpatialCard();
  }

  private buildProceduralCamera() {
    this.bodyMat = new THREE.MeshStandardMaterial({
      color: 0x141218,
      roughness: 0.45,
      metalness: 0.25,
    });
    this.accentMat = new THREE.MeshStandardMaterial({
      color: 0xff4d8d,
      roughness: 0.3,
      metalness: 0.55,
    });
    const chromeMat = new THREE.MeshStandardMaterial({
      color: 0xe5d8e0,
      roughness: 0.2,
      metalness: 0.85,
    });
    const glassMat = new THREE.MeshPhysicalMaterial({
      color: 0x0a0d18,
      roughness: 0.05,
      metalness: 0.1,
      transmission: 0.35,
      clearcoat: 1.0,
    });

    const body = new THREE.Mesh(
      new THREE.BoxGeometry(0.32, 0.2, 0.11),
      this.bodyMat,
    );
    this.cameraRig.add(body);

    const topPlate = new THREE.Mesh(
      new THREE.BoxGeometry(0.322, 0.032, 0.112),
      this.accentMat,
    );
    topPlate.position.set(0, 0.095, 0);
    this.cameraRig.add(topPlate);

    const grip = new THREE.Mesh(
      new THREE.BoxGeometry(0.065, 0.18, 0.04),
      this.bodyMat,
    );
    grip.position.set(0.11, -0.005, 0.06);
    this.cameraRig.add(grip);

    const barrelOuter = new THREE.Mesh(
      new THREE.CylinderGeometry(0.072, 0.072, 0.07, 40),
      chromeMat,
    );
    barrelOuter.rotation.x = Math.PI / 2;
    barrelOuter.position.set(-0.025, -0.005, 0.085);
    this.cameraRig.add(barrelOuter);

    const pinkRing = new THREE.Mesh(
      new THREE.TorusGeometry(0.073, 0.006, 16, 48),
      this.accentMat,
    );
    pinkRing.position.set(-0.025, -0.005, 0.11);
    this.cameraRig.add(pinkRing);

    const barrelInner = new THREE.Mesh(
      new THREE.CylinderGeometry(0.058, 0.062, 0.05, 36),
      this.bodyMat,
    );
    barrelInner.rotation.x = Math.PI / 2;
    barrelInner.position.set(-0.025, -0.005, 0.115);
    this.cameraRig.add(barrelInner);

    const glass = new THREE.Mesh(
      new THREE.SphereGeometry(0.052, 32, 24, 0, Math.PI * 2, 0, Math.PI * 0.4),
      glassMat,
    );
    glass.rotation.x = Math.PI / 2;
    glass.position.set(-0.025, -0.005, 0.115);
    this.cameraRig.add(glass);

    const shutter = new THREE.Mesh(
      new THREE.CylinderGeometry(0.02, 0.02, 0.018, 24),
      chromeMat,
    );
    shutter.position.set(0.105, 0.118, 0.015);
    this.cameraRig.add(shutter);

    const dial = new THREE.Mesh(
      new THREE.CylinderGeometry(0.026, 0.026, 0.016, 24),
      this.bodyMat,
    );
    dial.position.set(0.045, 0.118, -0.01);
    this.cameraRig.add(dial);

    const pedestal = new THREE.Mesh(
      new THREE.CylinderGeometry(0.24, 0.26, 0.02, 48),
      new THREE.MeshStandardMaterial({
        color: 0x1a1520,
        roughness: 0.3,
        metalness: 0.4,
      }),
    );
    pedestal.position.set(0, -0.135, 0);
    this.cameraRig.add(pedestal);
  }

  private buildSpatialCard() {
    this.infoCard = new xb.UICard({
      size: { width: 0.56, height: 'auto' },
      manipulation: true,
      edge: true,
      style: {
        flexDirection: 'column',
        gap: 10,
        padding: 20,
        backgroundColor: '#141218',
        borderRadius: 20,
      },
    });
    this.infoCard.position.set(0, 1.05, -0.92);

    this.titleText = new xb.UIText({
      text: 'thebunny cammy',
      style: { fontSize: 24, color: '#ff4d8d' },
    });
    this.specText = new xb.UIText({
      text: 'Digital Camera Showcase',
      style: { fontSize: 15, color: '#e4d8e0' },
    });
    this.priceText = new xb.UIText({
      text: 'Hourly & Daily Rental',
      style: { fontSize: 18, color: '#ffffff' },
    });
    this.statusText = new xb.UIText({
      text: 'Turntable: Rotating',
      style: { fontSize: 14, color: '#a1a1aa' },
    });

    const toggleSpinBtn = new xb.UIButton({
      label: 'Toggle Turntable',
      style: {
        backgroundColor: '#ff4d8d',
        color: '#09090b',
        borderRadius: 10,
      },
      onClick: () => {
        this.autoSpin = !this.autoSpin;
        if (this.statusText) {
          this.statusText.text = this.autoSpin
            ? 'Turntable: Rotating'
            : 'Turntable: Paused';
        }
      },
    });

    this.infoCard.add(
      this.titleText,
      this.specText,
      this.priceText,
      this.statusText,
      toggleSpinBtn,
    );
    this.add(this.infoCard);
  }

  setCamera(cam: CameraItem) {
    if (this.titleText) this.titleText.text = cam.name;
    if (this.specText) this.specText.text = cam.specs;
    if (this.priceText) {
      const summary = getCameraRateSummary(cam);
      this.priceText.text = `${summary.minHourlyPrice} THB/${summary.minHourlyLabel}  |  ${summary.oneDayPrice} THB/day`;
    }
    if (this.statusText) {
      this.statusText.text = `Stock: ${cam.availableUnits}/${cam.totalUnits} units  |  Batteries: ${cam.batteriesAvailable}/${cam.batteriesTotal}`;
    }

    if (this.accentMat) {
      if (cam.category === 'Retro Film-Look') {
        this.accentMat.color.set(0xe5d8e0);
      } else if (cam.category === 'Street Pocket') {
        this.accentMat.color.set(0xf472b6);
      } else {
        this.accentMat.color.set(0xff4d8d);
      }
    }
  }

  bindPointer(canvas: HTMLCanvasElement, signal: AbortSignal) {
    canvas.addEventListener(
      'pointerdown',
      (e) => {
        this.isDragging = true;
        this.lastPointerX = e.clientX;
        this.autoSpin = false;
      },
      { signal },
    );
    window.addEventListener(
      'pointermove',
      (e) => {
        if (!this.isDragging) return;
        const dx = e.clientX - this.lastPointerX;
        this.lastPointerX = e.clientX;
        this.targetRotationY += dx * 0.012;
      },
      { signal },
    );
    window.addEventListener(
      'pointerup',
      () => {
        this.isDragging = false;
      },
      { signal },
    );
  }

  update() {
    if (this.autoSpin) {
      this.targetRotationY += 0.008;
    }
    this.cameraRig.rotation.y +=
      (this.targetRotationY - this.cameraRig.rotation.y) * 0.12;
  }
}

let initialized = false;
let stageScript: BunnyCameraStageScript | null = null;
let modalEl: HTMLElement | null = null;
let canvasEl: HTMLCanvasElement | null = null;
let titleEl: HTMLElement | null = null;
let stageAbortController: AbortController | null = null;

function ensurePersistentModal() {
  if (modalEl && canvasEl && titleEl) return;
  modalEl = document.createElement('div');
  modalEl.id = 'xr-studio-persistent-modal';
  modalEl.className =
    'fixed inset-0 z-50 hidden items-center justify-center bg-black/85 backdrop-blur-sm p-3 sm:p-4';
  modalEl.innerHTML = `
    <div class="w-full max-w-4xl max-h-[92dvh] overflow-y-auto rounded-2xl border border-[#FF4D8D]/40 bg-[#121015] p-4 sm:p-5 shadow-2xl space-y-4">
      <div class="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 pb-3">
        <div class="min-w-0">
          <p class="text-xs text-[#FF4D8D]">XR Blocks Spatial Camera Preview</p>
          <h3 id="xr-persistent-title" class="font-display text-base sm:text-lg font-semibold text-white truncate">thebunny cammy</h3>
        </div>
        <div class="flex items-center gap-2">
          <button id="xr-persistent-enter-btn" class="min-h-[40px] rounded-xl bg-[#FF4D8D] px-4 py-2 text-xs font-semibold text-[#09090B] hover:bg-[#FF6BA0]">
            เปิดโหมด WebXR
          </button>
          <button id="xr-persistent-close-btn" class="min-h-[40px] rounded-xl border border-white/15 px-3.5 py-2 text-xs text-zinc-300 hover:text-white">
            ปิด
          </button>
        </div>
      </div>
      <div class="relative h-[320px] sm:h-[440px] w-full overflow-hidden rounded-xl border border-white/10 bg-[#070609]">
        <canvas id="xr-persistent-canvas" class="h-full w-full block cursor-grab active:cursor-grabbing"></canvas>
        <p class="pointer-events-none absolute bottom-3 left-4 right-4 text-xs text-zinc-400">
          ลากเพื่อหมุนชมกล้อง 3D · กดปุ่มใน Spatial Card เพื่อสลับการหมุนอัตโนมัติ
        </p>
      </div>
    </div>
  `;
  document.body.appendChild(modalEl);

  canvasEl = modalEl.querySelector('#xr-persistent-canvas') as HTMLCanvasElement;
  titleEl = modalEl.querySelector('#xr-persistent-title') as HTMLElement;

  modalEl.querySelector('#xr-persistent-close-btn')?.addEventListener('click', () => {
    modalEl?.classList.add('hidden');
    modalEl?.classList.remove('flex');
    try {
      xb.core.renderer?.setAnimationLoop(null);
    } catch {
      // Ignore renderer pause errors
    }
  });

  modalEl.querySelector('#xr-persistent-enter-btn')?.addEventListener('click', async () => {
    const res = await startWebXRSessionFromStage();
    showToast(res.message, res.ok ? 'success' : 'pink');
  });
}

export function disposeCameraXRStage(): void {
  stageAbortController?.abort();
  stageAbortController = null;
  try {
    xb.core.renderer?.setAnimationLoop(null);
  } catch {
    // Ignore renderer stop errors
  }
}

export async function openCameraXRModal(camera: CameraItem): Promise<void> {
  ensurePersistentModal();
  if (!modalEl || !canvasEl || !titleEl) return;

  titleEl.textContent = escapeHtml(camera.name);
  modalEl.classList.remove('hidden');
  modalEl.classList.add('flex');

  try {
    if (!initialized) {
      initialized = true;
      stageAbortController?.abort();
      stageAbortController = new AbortController();

      stageScript = new BunnyCameraStageScript();
      xb.add(stageScript);

      const options = new xb.Options();
      options.canvas = canvasEl;
      options.xrButton.enabled = false;
      options.enableSimulator = false;
      options.reticles.enabled = true;
      await xb.init(options);
      stageScript.bindPointer(canvasEl, stageAbortController.signal);

      const resizeToContainer = () => {
        if (!modalEl || modalEl.classList.contains('hidden')) return;
        const parent = canvasEl?.parentElement;
        if (!parent || !xb.core.renderer) return;
        const width = Math.max(280, parent.clientWidth);
        const height = Math.max(220, parent.clientHeight);
        xb.core.camera.aspect = width / height;
        xb.core.camera.updateProjectionMatrix();
        xb.core.renderer.setSize(width, height, false);
      };
      resizeToContainer();
      window.addEventListener('resize', resizeToContainer, {
        signal: stageAbortController.signal,
      });
    } else if (xb.core.renderer && xb.core.scene && xb.core.camera) {
      xb.core.renderer.setAnimationLoop(() => {
        try {
          stageScript?.update();
          xb.core.renderer.render(xb.core.scene, xb.core.camera);
        } catch {
          // Ignore single frame errors
        }
      });
    }

    stageScript?.setCamera(camera);
    requestAnimationFrame(() => {
      if (!modalEl || modalEl.classList.contains('hidden')) return;
      const parent = canvasEl?.parentElement;
      if (parent && xb.core.renderer) {
        const width = Math.max(280, parent.clientWidth);
        const height = Math.max(220, parent.clientHeight);
        xb.core.camera.aspect = width / height;
        xb.core.camera.updateProjectionMatrix();
        xb.core.renderer.setSize(width, height, false);
      }
    });
  } catch {
    initialized = false;
    stageAbortController?.abort();
    stageAbortController = null;
    modalEl.classList.add('hidden');
    modalEl.classList.remove('flex');
    showToast('อุปกรณ์นี้ไม่รองรับโหมดแสดงผล 3D กรุณาดูรูปภาพและสเปกกล้องหน้าร้านแทนค่ะ', 'warning');
  }
}

export async function startWebXRSessionFromStage(): Promise<{ ok: boolean; message: string }> {
  try {
    const manager = xb.core.webXRSessionManager;
    if (!manager || manager.isXRSupported() !== true) {
      return {
        ok: false,
        message: 'เบราว์เซอร์หรืออุปกรณ์นี้ยังไม่รองรับ WebXR (สามารถหมุนชมโมเดล 3D ได้ทันที)',
      };
    }
    await manager.startSession();
    return { ok: true, message: 'กำลังเข้าสู่โหมด WebXR' };
  } catch {
    return {
      ok: false,
      message: 'ไม่สามารถเปิดโหมด WebXR บนอุปกรณ์นี้ได้',
    };
  }
}
