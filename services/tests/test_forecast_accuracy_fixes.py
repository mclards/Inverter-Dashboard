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


@pytest.mark.parametrize("mod", [fe, fe_backend])
def test_forecast_qa_does_not_overwrite_inverter_actuals_with_stale_audit_stops(mod, monkeypatch):
    monkeypatch.setattr(mod, "clear_forecast_data_cache", lambda: None)

    inv_actual = np.zeros(mod.SLOTS_DAY, dtype=float)
    inv_actual[mod.SOLAR_START_SLOT:mod.SOLAR_END_SLOT] = 800.0
    fc_vals = np.zeros(mod.SLOTS_DAY, dtype=float)
    fc_vals[mod.SOLAR_START_SLOT:mod.SOLAR_END_SLOT] = 900.0
    present = np.zeros(mod.SLOTS_DAY, dtype=bool)
    present[mod.SOLAR_START_SLOT:mod.SOLAR_END_SLOT] = True
    est = np.zeros(mod.SLOTS_DAY, dtype=float)
    est[mod.SOLAR_START_SLOT:mod.SOLAR_END_SLOT] = 1500.0

    monkeypatch.setattr(mod, "resolve_actual_5min_for_date", lambda day: (inv_actual.copy(), present.copy(), "inverter"))
    monkeypatch.setattr(mod, "load_dayahead_with_presence", lambda day: (fc_vals.copy(), present.copy()))
    monkeypatch.setattr(mod, "_load_dayahead_bands_from_db", lambda day: (None, None))
    monkeypatch.setattr(
        mod,
        "build_operational_constraint_mask",
        lambda day: (
            present.copy(),
            {
                "operational_mask": present.copy(),
                "cap_dispatch_mask": np.zeros(mod.SLOTS_DAY, dtype=bool),
                "manual_constraint_mask": present.copy(),
            },
        ),
    )
    monkeypatch.setattr(mod, "_build_1000h_inverter_outage_mask", lambda day: np.zeros(mod.SLOTS_DAY, dtype=bool))
    monkeypatch.setattr(mod, "_detect_outage_slots", lambda day: np.zeros(mod.SLOTS_DAY, dtype=bool))
    monkeypatch.setattr(mod, "load_forecast_weather_snapshot", lambda day: None)
    monkeypatch.setattr(mod, "load_solcast_snapshot", lambda day: {"est_actual_kwh": est, "forecast_kwh": est, "present": present})
    monkeypatch.setattr(mod, "load_forecast_weather_for_day", lambda *a, **kw: None)
    monkeypatch.setattr(mod, "_fetch_run_audit_meta", lambda day: {"provider_used": "ml_local", "run_audit_id": 1})
    monkeypatch.setattr(mod, "update_forecast_weather_snapshot_meta", lambda *a, **kw: True)

    captured = {}

    def fake_persist(target_date, run_audit_meta, metrics, fc, actual_recon, actual_source, usable_mask, actual_present_arr, fc_present_arr, exclude_arr, manual_mask_arr, cap_mask_arr, **kwargs):
        captured["actual_recon"] = actual_recon.copy()
        captured["manual_mask_arr"] = manual_mask_arr.copy()
        captured["actual_source"] = actual_source

    monkeypatch.setattr(mod, "_persist_qa_comparison", fake_persist)
    mod.forecast_qa(date(2026, 12, 16))

    assert captured["actual_source"] == "inverter"
    assert captured["actual_recon"][120] == pytest.approx(800.0)
    assert int(np.count_nonzero(captured["manual_mask_arr"][mod.SOLAR_START_SLOT:mod.SOLAR_END_SLOT])) == 0


@pytest.mark.parametrize("mod", [fe, fe_backend])
def test_query_audit_log_latest_before_respects_min_ts(mod, tmp_path):
    import sqlite3
    db = tmp_path / "audit.db"
    conn = sqlite3.connect(db)
    conn.execute("CREATE TABLE audit_log (id INTEGER PRIMARY KEY, ts INTEGER, inverter INTEGER, node INTEGER, action TEXT, scope TEXT, result TEXT)")
    conn.execute("INSERT INTO audit_log (ts, inverter, node, action, scope, result) VALUES (1000, 7, 1, 'STOP', 'inverter', 'ok')")
    conn.commit()
    conn.close()

    assert mod._query_audit_log_latest_before(db, before_ms=10000, min_ts_ms=5000) == []
    assert len(mod._query_audit_log_latest_before(db, before_ms=10000, min_ts_ms=500)) == 1


@pytest.mark.parametrize("mod", [fe, fe_backend])
def test_activity_v2_allows_twilight_zero_coverage_and_rejects_midday_nan(mod, monkeypatch):
    monkeypatch.setattr(mod, "_get_inverter_node_map", lambda: {1: [1, 2, 3, 4], 19: []})
    inv1 = np.zeros(mod.SLOTS_DAY, dtype=float)
    inv1[65:208] = 100.0
    monkeypatch.setattr(mod, "_load_inverter_energy_for_day", lambda day: {1: inv1})
    sample = {
        "day": "2026-12-14",
        "cap_dispatch_mask": np.zeros(mod.SLOTS_DAY, dtype=bool),
        "inverter_outage_mask": np.zeros(mod.SLOTS_DAY, dtype=bool),
    }

    cov_twilight_gap = np.ones(mod.SLOTS_DAY, dtype=float)
    cov_twilight_gap[:mod.SOLAR_START_SLOT + 1] = 0.0
    cov_twilight_gap[mod.SOLAR_END_SLOT:] = 0.0
    monkeypatch.setattr(mod, "_load_energy_reporting_coverage", lambda day: cov_twilight_gap)
    profiles, reasons = mod._build_capacity_weighted_activity_profiles([sample])
    assert "default" in profiles
    assert profiles["default"]["active_capacity_fraction"][mod.SOLAR_START_SLOT] == 0.0
    assert np.all(np.isfinite(profiles["default"]["active_capacity_fraction"]))
    ok_art, err_art = mod._validate_forecast_artifact({
        "schema_version": 2,
        "training_cutoff_date": "2026-12-15",
        "activity_records": [],
        "capacity_weighted_profiles": profiles,
    }, target_date=date(2026, 12, 16))
    assert (ok_art, err_art) == (True, None)

    cov_midday_gap = np.ones(mod.SLOTS_DAY, dtype=float)
    cov_midday_gap[120] = 0.0
    monkeypatch.setattr(mod, "_load_energy_reporting_coverage", lambda day: cov_midday_gap)
    profiles2, reasons2 = mod._build_capacity_weighted_activity_profiles([sample])
    assert profiles2 == {}
    assert reasons2.get("nan_cascaded_profile") == 1


@pytest.mark.parametrize("mod", [fe, fe_backend])
def test_read_auto_horizon_days_clamps_and_defaults(mod, monkeypatch):
    monkeypatch.setattr(mod, "_setting_float_or_none", lambda key, lo, hi: None)
    assert mod._read_auto_horizon_days() == 7

    def _mock_setting(val):
        return lambda key, lo, hi: max(lo, min(hi, float(val))) if val is not None else None

    monkeypatch.setattr(mod, "_setting_float_or_none", _mock_setting(10))
    assert mod._read_auto_horizon_days() == 10

    monkeypatch.setattr(mod, "_setting_float_or_none", _mock_setting(99))
    assert mod._read_auto_horizon_days() == 15

    monkeypatch.setattr(mod, "_setting_float_or_none", _mock_setting(0))
    assert mod._read_auto_horizon_days() == 1

