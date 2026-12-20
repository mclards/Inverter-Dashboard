"""Field Calibration register I/O core — transport-agnostic.

This module contains the single-source logic for reading calibration data
from INGECON inverters. Functions are transport-neutral — the caller injects
a pymodbus-style client and a per-IP threading.Lock.

Shared by:
  - services/inverter_engine.py (FastAPI layer with async wrapper + fleet client map)
  - CalibratorService.py (serial Modbus client — future)

No I/O beyond Modbus; no SQLite; no FastAPI/uvicorn dependencies.
Register map & field decoder: services/calibration_decoder.py (import-only).

Plan: plans/2026-05-12-inverter-calibration-tool.md
"""
from __future__ import annotations

import inspect as _inspect
import time
from typing import List
from services import calibration_decoder as _calib_dec

# ─── Constants ────────────────────────────────────────────────────────────

_CALIB_READ_BASE  = _calib_dec.CALIBRATION_BLOCK_BASE   # 80
_CALIB_READ_COUNT = _calib_dec.CALIBRATION_BLOCK_LEN    # 15

def _call_client(fn, *args, **kwargs):
    """Invoke a pymodbus method safely across pymodbus 2.5.3 (`unit=` via **kwargs),
    3.0-3.9 (`slave=` explicit + **kwargs), 3.10+ (`device_id=` explicit), and mocks.

    Inspects the callable's signature first so `**kwargs` never silently swallows
    an unsupported keyword and defaults to slave/unit 0 (broadcast).
    """
    target = kwargs.pop("unit", kwargs.pop("slave", kwargs.pop("device_id", None)))
    if target is None:
        return fn(*args, **kwargs)
    try:
        params = _inspect.signature(fn).parameters
    except (TypeError, ValueError):
        params = {}
    for kw in ("slave", "device_id", "unit"):
        if kw in params:
            return fn(*args, **{kw: target}, **kwargs)
    try:
        return fn(*args, unit=target, **kwargs)
    except TypeError:
        try:
            return fn(*args, slave=target, **kwargs)
        except TypeError:
            try:
                return fn(*args, device_id=target, **kwargs)
            except TypeError:
                return fn(*args, **kwargs)

def _read_calibration_block_sync(client, lock, slave: int,
                                   base: int = _CALIB_READ_BASE,
                                   count: int = _CALIB_READ_COUNT) -> dict:
    """Blocking FC03 read of the calibration block. Returns raw regs.

    Caller holds the executor; we hold the per-IP lock only for the wire
    transaction (~50 ms) so the poller can resume immediately.
    """
    try:
        with lock:
            r = _call_client(client.read_holding_registers, address=base, count=count, unit=slave)
        if r is None:
            return {"ok": False, "error": "null_response"}
        if r.isError():
            return {"ok": False, "error": f"modbus_error: {r}"}
        regs = list(r.registers) if hasattr(r, "registers") else []
        if len(regs) < count:
            return {"ok": False, "error": f"short_frame: got {len(regs)}/{count}"}
        return {"ok": True, "regs": regs, "base": base, "count": count}
    except Exception as exc:
        if isinstance(exc, OSError):
            try:
                client.close()
            except Exception:
                pass
        return {"ok": False, "error": f"exception: {exc}"}

def _read_live_for_calibration_sync(client, lock, slave: int) -> dict:
    """Read the input registers that pair with each calibration scale factor."""
    out = {
        "vac1_v": None, "vac2_v": None, "vac3_v": None,
        "iac1_a": None, "iac2_a": None, "iac3_a": None,
        "vdc_v": None,  "idc_a": None,  "pac_w": None,
        "qac_var": None, "vpv_p_v": None, "vpv_n_v": None,
        "state_raw":       None,
        "state_phase":     None,
        "state_stop":      None,
        "state_blocked":   None,
        "state_grid_fault": None,
        "nominal_power_w": None,
        "pct_of_pn":       None,
        "read_at_ms": int(time.time() * 1000),
    }
    try:
        with lock:
            r1 = _call_client(client.read_input_registers, address=0, count=19, unit=slave)
            r2 = _call_client(client.read_input_registers, address=64, count=13, unit=slave)
        if r1 is not None and not r1.isError() and hasattr(r1, "registers"):
            regs = list(r1.registers)
            def g(i):
                return int(regs[i]) & 0xFFFF if i < len(regs) else None
            # Vac/Iac decoded raw — no scaling needed; matches what the LCD
            # shows. PAC at addr 18 is in WATTS via raw × 10 convention, but
            # we display the raw inverter value here so the operator sees
            # the same number the display shows during calibration.
            out["vdc_v"]  = g(8)
            # Idc (addr 9) and Pac (addr 18) are SIGNED int16 per the
            # INGECON Modbus reference (Reg 30010 Idc — signed, 1 A/LSB;
            # Reg 30019 Pac — signed, tens of W). At idle the Ipv sensor
            # zero-offset reads slightly negative (e.g. -18 A → 0xFFEE),
            # which displayed as 65518 A in the Utility Tool when this
            # path used u16. Fixed 2026-05-21.
            idc_raw = g(9)
            if idc_raw is not None:
                out["idc_a"] = idc_raw - 0x10000 if idc_raw & 0x8000 else idc_raw
            out["vac1_v"] = g(10)
            out["vac2_v"] = g(11)
            out["vac3_v"] = g(12)
            out["iac1_a"] = g(13)
            out["iac2_a"] = g(14)
            out["iac3_a"] = g(15)
            pac_raw = g(18)
            if pac_raw is not None:
                if pac_raw & 0x8000:
                    pac_raw -= 0x10000
                # raw × 10 = real W (PDF page 7, "30019 PAC in tens of Watt")
                out["pac_w"] = pac_raw * 10
        if r2 is not None and not r2.isError() and hasattr(r2, "registers"):
            regs2 = list(r2.registers)
            def g2(i):
                return int(regs2[i]) & 0xFFFF if i < len(regs2) else None
            # Qac at addr 68 (reg 4 of this read) — Int16 signed, raw × 10 = VAr.
            q_raw = g2(4)
            if q_raw is not None:
                if q_raw & 0x8000:
                    q_raw -= 0x10000
                out["qac_var"] = q_raw * 10
            # Estado bitfield at addr 73 (reg 9 of this read) — Slice κ.10.
            estado_raw = g2(9)
            if estado_raw is not None:
                out["state_raw"]        = estado_raw
                out["state_phase"]      = estado_raw & 0xFF
                out["state_stop"]       = 1 if (estado_raw & 0x0100) else 0
                out["state_blocked"]    = 1 if (estado_raw & 0x0200) else 0
                out["state_grid_fault"] = 1 if (estado_raw & 0x0400) else 0
            out["vpv_n_v"] = g2(10)   # addr 74
            out["vpv_p_v"] = g2(11)   # addr 75
            # NominalPower at addr 76 (reg 12 of this read) — reported in
            # tens of W; × 10 → W. Required for the Pac/Pn safety gate.
            nom_raw = g2(12)
            if nom_raw is not None:
                out["nominal_power_w"] = int(nom_raw) * 10
        # Derive %Pn for the operator-facing context. Defensive: skip when
        # nominal_power_w is 0/None so we never divide by zero.
        if out["pac_w"] is not None and out["nominal_power_w"]:
            try:
                out["pct_of_pn"] = round(
                    100.0 * float(out["pac_w"]) / float(out["nominal_power_w"]), 1,
                )
            except (TypeError, ValueError, ZeroDivisionError):
                out["pct_of_pn"] = None
    except Exception as exc:
        # Best-effort: any value we already populated stays; rest stays None.
        if isinstance(exc, OSError):
            try:
                client.close()
            except Exception:
                pass
        out["_warn"] = f"live_read_partial: {exc}"
    return out

# ─── Field Check / Commissioning Diagnostics (read-only) ──────────────────

_ALARM_BITS: List[tuple] = [
    (0x0001, "ALARMA_FRED"),
    (0x0002, "ALARMA_VRED"),
    (0x0004, "ALARMA_PI_ANA"),
    (0x0008, "ALARMA_RESET_WD"),
    (0x0010, "ALARMA_IRED_EFICAZ"),
    (0x0020, "ALARMA_TEMPERATURA"),
    (0x0040, "ALARMA_LEC_ADC"),
    (0x0080, "ALARMA_IRED_INSTA"),
    (0x0100, "ALARMA_PROT_AC"),
    (0x0200, "ALARMA_PROT_DC"),
    (0x0400, "ALARMA_PARO_AISL_DC"),
    (0x0800, "ALARMA_FRAMA"),
    (0x1000, "ALARMA_PARO_MANUAL"),
    (0x2000, "ALARMA_CONFIG"),
    (0x4000, "ALARMA_VIN"),
    (0x8000, "ALARMA_VPV_MED_MIN"),
]

def _decode_alarm_names(mask: int) -> List[str]:
    m = int(mask) & 0xFFFF
    return [name for bit, name in _ALARM_BITS if m & bit]

def _decode_power_reduction_flags(bits: int) -> dict:
    b = int(bits) & 0xFFFF
    return {
        "power_limitation": bool(b & 0x0001),
        "modbus_apc":       bool(b & 0x0002),
        "max_freq":         bool(b & 0x0004),
        "grid_fault":       bool(b & 0x0008),
        "high_vdc":         bool(b & 0x0010),
        "high_temp":        bool(b & 0x0020),
        "fan_or_imax":      bool(b & 0x04C0),
    }

def _read_node_check_sync(client, lock, slave: int) -> dict:
    """Expanded read-only FC04 snapshot for Field Check / commissioning.

    Reads:
      • 0..19   (30001–30020): latched alarms, Vdc, Idc, Vac1–3, Iac1–3, CosFi, SigSinFi, Pac, Fac
      • 64..76  (30065–30077): inst/maint alarms, Qac, Zpos, Zneg, TempCI, TempINT, Estado, VpvN, VpvP, NominalPower
      • 116..117 (30117–30118, best-effort): power-reduction bitfield & RedPotencia %

    Measures round-trip latency (`rtt_ms`) and derives vac_avg_v, iac_avg_a,
    iac_unbalance_pct, and pct_of_pn. Never writes.
    """
    t0 = time.monotonic()
    out = {
        "rtt_ms": None,
        "vac1_v": None, "vac2_v": None, "vac3_v": None, "vac_avg_v": None,
        "iac1_a": None, "iac2_a": None, "iac3_a": None, "iac_avg_a": None,
        "iac_unbalance_pct": None,
        "fac_hz": None,
        "cosphi": None,
        "sig_sin_fi": None,
        "vdc_v": None, "idc_a": None, "pac_w": None, "qac_var": None,
        "vpv_p_v": None, "vpv_n_v": None,
        "zpos_kohm": None, "zneg_kohm": None,
        "temp_ci_c": None, "temp_ci_fault": False, "temp_int_c": None,
        "state_raw": None, "state_phase": None,
        "state_stop": None, "state_blocked": None, "state_grid_fault": None,
        "nominal_power_w": None, "pct_of_pn": None,
        "alarm_latched_raw": None, "alarm_latched_hex": None, "alarm_latched_names": [],
        "alarm_inst_raw": None, "alarm_inst_hex": None, "alarm_inst_names": [],
        "alarm_maint_raw": None, "alarm_maint_hex": None, "alarm_maint_names": [],
        "power_reduction_bits": None, "power_reduction_pct": None,
        "power_reduction_flags": None,
        "read_at_ms": int(time.time() * 1000),
    }

    def _i16(u):
        return u - 0x10000 if u & 0x8000 else u

    try:
        with lock:
            r1 = _call_client(client.read_input_registers, address=0, count=20, unit=slave)
            r2 = _call_client(client.read_input_registers, address=64, count=13, unit=slave)
            try:
                r3 = _call_client(client.read_input_registers, address=116, count=2, unit=slave)
            except Exception:
                r3 = None
        out["rtt_ms"] = round((time.monotonic() - t0) * 1000.0, 1)

        if r1 is not None and not r1.isError() and hasattr(r1, "registers"):
            regs = list(r1.registers)
            def g(i):
                return int(regs[i]) & 0xFFFF if i < len(regs) else None
            al_hi, al_lo = g(6), g(7)
            if al_hi is not None and al_lo is not None:
                al = ((al_hi << 16) | al_lo) & 0xFFFFFFFF
                out["alarm_latched_raw"] = al
                out["alarm_latched_hex"] = f"0x{al:08X}"
                out["alarm_latched_names"] = _decode_alarm_names(al & 0xFFFF)
            out["vdc_v"] = g(8)
            idc_raw = g(9)
            if idc_raw is not None:
                out["idc_a"] = _i16(idc_raw)
            out["vac1_v"] = g(10)
            out["vac2_v"] = g(11)
            out["vac3_v"] = g(12)
            out["iac1_a"] = g(13)
            out["iac2_a"] = g(14)
            out["iac3_a"] = g(15)
            cf_raw = g(16)
            if cf_raw is not None:
                out["cosphi"] = round(_i16(cf_raw) / 1000.0, 3)
            out["sig_sin_fi"] = g(17)
            pac_raw = g(18)
            if pac_raw is not None:
                out["pac_w"] = _i16(pac_raw) * 10
            fac_raw = g(19)
            if fac_raw is not None:
                out["fac_hz"] = round(fac_raw / 100.0, 2)

        if r2 is not None and not r2.isError() and hasattr(r2, "registers"):
            regs2 = list(r2.registers)
            def g2(i):
                return int(regs2[i]) & 0xFFFF if i < len(regs2) else None
            ai_hi, ai_lo = g2(0), g2(1)
            if ai_hi is not None and ai_lo is not None:
                ai = ((ai_hi << 16) | ai_lo) & 0xFFFFFFFF
                out["alarm_inst_raw"] = ai
                out["alarm_inst_hex"] = f"0x{ai:08X}"
                out["alarm_inst_names"] = _decode_alarm_names(ai & 0xFFFF)
            am_hi, am_lo = g2(2), g2(3)
            if am_hi is not None and am_lo is not None:
                am = ((am_hi << 16) | am_lo) & 0xFFFFFFFF
                out["alarm_maint_raw"] = am
                out["alarm_maint_hex"] = f"0x{am:08X}"
                out["alarm_maint_names"] = _decode_alarm_names(am & 0xFFFF)
            q_raw = g2(4)
            if q_raw is not None:
                out["qac_var"] = _i16(q_raw) * 10
            out["zpos_kohm"] = g2(5)
            out["zneg_kohm"] = g2(6)
            tci_raw = g2(7)
            if tci_raw is not None:
                tci_s = _i16(tci_raw)
                if tci_s == -14:
                    out["temp_ci_c"] = None
                    out["temp_ci_fault"] = True
                elif tci_s == 0:
                    out["temp_ci_c"] = None
                else:
                    # -1 ISM-parity offset (matches Inverter-Modbus-Reference.md §1.5)
                    out["temp_ci_c"] = tci_s - 1
            tint_raw = g2(8)
            if tint_raw is not None:
                tint_s = _i16(tint_raw)
                out["temp_int_c"] = None if tint_s == 0 else tint_s
            estado_raw = g2(9)
            if estado_raw is not None:
                out["state_raw"]        = estado_raw
                out["state_phase"]      = estado_raw & 0xFF
                out["state_stop"]       = 1 if (estado_raw & 0x0100) else 0
                out["state_blocked"]    = 1 if (estado_raw & 0x0200) else 0
                out["state_grid_fault"] = 1 if (estado_raw & 0x0400) else 0
            out["vpv_n_v"] = g2(10)
            out["vpv_p_v"] = g2(11)
            nom_raw = g2(12)
            if nom_raw is not None:
                out["nominal_power_w"] = int(nom_raw) * 10

        if r3 is not None and not r3.isError() and hasattr(r3, "registers"):
            regs3 = list(r3.registers)
            if len(regs3) >= 1:
                pr_bits = int(regs3[0]) & 0xFFFF
                out["power_reduction_bits"] = pr_bits
                out["power_reduction_flags"] = _decode_power_reduction_flags(pr_bits)
            if len(regs3) >= 2:
                raw_pct = int(regs3[1]) & 0xFFFF
                if 0 <= raw_pct <= 100:
                    out["power_reduction_pct"] = raw_pct

        vacs = [v for v in (out["vac1_v"], out["vac2_v"], out["vac3_v"]) if v is not None]
        if vacs:
            out["vac_avg_v"] = round(sum(vacs) / float(len(vacs)), 1)
        iacs = [v for v in (out["iac1_a"], out["iac2_a"], out["iac3_a"]) if v is not None]
        if iacs:
            iac_avg = sum(iacs) / float(len(iacs))
            out["iac_avg_a"] = round(iac_avg, 1)
            if iac_avg >= 5.0:
                out["iac_unbalance_pct"] = round(
                    (max(iacs) - min(iacs)) / iac_avg * 100.0, 2,
                )
        if out["pac_w"] is not None and out["nominal_power_w"]:
            try:
                out["pct_of_pn"] = round(
                    100.0 * float(out["pac_w"]) / float(out["nominal_power_w"]), 1,
                )
            except (TypeError, ValueError, ZeroDivisionError):
                out["pct_of_pn"] = None
    except Exception as exc:
        if isinstance(exc, OSError):
            try:
                client.close()
            except Exception:
                pass
        out["rtt_ms"] = round((time.monotonic() - t0) * 1000.0, 1)
        out["_warn"] = f"node_check_partial: {exc}"
    return out
