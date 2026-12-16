"""Focused regression tests for Day-Ahead Forecast accuracy and pipeline fixes."""

from datetime import date
import numpy as np
import pytest

import services.forecast_engine as fe
import backend.engines.forecast.forecast_engine as fe_backend


def _solcast_row(slot: int, val_kwh: float | None):
    val_mw = (val_kwh * 12.0 / 1000.0) if val_kwh is not None else None
    return (slot, val_kwh, val_kwh, val_kwh, None, val_mw, val_mw, val_mw, None, 1797000000, "solcast_toolkit")


@pytest.mark.parametrize("mod", [fe, fe_backend])
def test_solcast_twilight_boundary_coverage_is_fresh_when_core_daylight_complete(mod):
    # Clean Digos daylight pull: slots 70..207 populated (138 slots), twilight slots 60..69 and 208..215 NULL.
    rows = []
    for s in range(60, 216):
        val = 1200.0 if 70 <= s <= 207 else None
        rows.append(_solcast_row(s, val))

    snap = mod._finalize_snapshot_from_rows("2026-12-17", rows)
    assert snap is not None
    assert snap["coverage_slots"] == 156
    assert snap["coverage_ratio"] == pytest.approx(1.0)
    assert snap["coverage_ratio"] >= mod.SOLCAST_COVERAGE_FRESH_THRESHOLD


@pytest.mark.parametrize("mod", [fe, fe_backend])
def test_solcast_midday_gap_still_penalizes_coverage(mod):
    rows = []
    for s in range(60, 216):
        if 70 <= s <= 207 and not (110 <= s <= 129):
            rows.append(_solcast_row(s, 1200.0))
        else:
            rows.append(_solcast_row(s, None))

    snap = mod._finalize_snapshot_from_rows("2026-12-17", rows)
    assert snap is not None
    assert snap["coverage_slots"] == 136
    assert snap["coverage_ratio"] < mod.SOLCAST_COVERAGE_FRESH_THRESHOLD


@pytest.mark.parametrize("mod", [fe, fe_backend])
def test_solcast_truncated_evening_penalizes_coverage(mod):
    # Truncated after slot 192 (16:00), missing afternoon generation window.
    rows = []
    for s in range(60, 216):
        val = 1200.0 if 70 <= s <= 192 else None
        rows.append(_solcast_row(s, val))

    snap = mod._finalize_snapshot_from_rows("2026-12-17", rows)
    assert snap is not None
    assert snap["coverage_ratio"] < mod.SOLCAST_COVERAGE_FRESH_THRESHOLD


@pytest.mark.parametrize("mod", [fe, fe_backend])
def test_resolve_actual_returns_inverter_source_for_full_and_small_tail_days(mod, monkeypatch):
    monkeypatch.setattr(mod, "_query_substation_metered_15min", lambda day: {})

    inv_vals = np.zeros(mod.SLOTS_DAY, dtype=float)
    inv_pres = np.zeros(mod.SLOTS_DAY, dtype=bool)
    inv_vals[70:208] = 850.0
    inv_pres[70:208] = True
    monkeypatch.setattr(mod, "load_actual_loss_adjusted_with_presence", lambda day: (inv_vals, inv_pres))

    est = np.zeros(mod.SLOTS_DAY, dtype=float)
    est[68:70] = 5.0
    est[208:210] = 5.0
    monkeypatch.setattr(mod, "load_solcast_snapshot", lambda day: {"est_actual_kwh": est})

    actual, present, source = mod.resolve_actual_5min_for_date("2026-12-15")
    assert source == "inverter"
    assert int(np.count_nonzero(present)) >= 138
    assert float(actual.sum()) > 100000.0


@pytest.mark.parametrize("mod", [fe, fe_backend])
def test_resolve_actual_marks_mixed_when_significant_est_actual_filled(mod, monkeypatch):
    monkeypatch.setattr(mod, "_query_substation_metered_15min", lambda day: {})

    inv_vals = np.zeros(mod.SLOTS_DAY, dtype=float)
    inv_pres = np.zeros(mod.SLOTS_DAY, dtype=bool)
    inv_vals[70:110] = 600.0
    inv_pres[70:110] = True
    monkeypatch.setattr(mod, "load_actual_loss_adjusted_with_presence", lambda day: (inv_vals, inv_pres))

    est = np.zeros(mod.SLOTS_DAY, dtype=float)
    est[110:150] = 1000.0
    monkeypatch.setattr(mod, "load_solcast_snapshot", lambda day: {"est_actual_kwh": est})

    _, _, source = mod.resolve_actual_5min_for_date("2026-12-15")
    assert source == "mixed"


@pytest.mark.parametrize("mod", [fe, fe_backend])
def test_forecast_qa_clears_caches_before_resolving(mod, monkeypatch):
    calls = []
    monkeypatch.setattr(mod, "clear_forecast_data_cache", lambda: calls.append("cleared"))
    monkeypatch.setattr(
        mod,
        "resolve_actual_5min_for_date",
        lambda day: (np.zeros(mod.SLOTS_DAY, dtype=float), np.zeros(mod.SLOTS_DAY, dtype=bool), "estimated"),
    )
    monkeypatch.setattr(mod, "load_dayahead_with_presence", lambda day: (None, None))
    monkeypatch.setattr(mod, "_load_dayahead_bands_from_db", lambda day: (None, None))

    mod.forecast_qa(date(2026, 12, 16))
    assert calls == ["cleared"]


@pytest.mark.parametrize("mod", [fe, fe_backend])
def test_compute_active_node_capacity_ratio(mod):
    assert mod.compute_active_node_capacity_ratio({"configured_inverters": 27, "enabled_nodes": 94}) == pytest.approx(94.0 / 108.0)
    assert mod.compute_active_node_capacity_ratio({"configured_inverters": 27, "enabled_nodes": 108}) == 1.0
    assert mod.compute_active_node_capacity_ratio({"configured_inverters": 27, "enabled_nodes": 20}) == 0.50
    assert mod.compute_active_node_capacity_ratio({"configured_inverters": 0, "enabled_nodes": 0}) == 1.0
