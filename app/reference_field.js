/**
 * Expected (reference) Earth magnetic field at the workstation site.
 *
 * Source : IGRF-14 (International Geomagnetic Reference Field, 14th generation),
 *          evaluated with the ppigrf 2.2.0 Python package.
 * Site   : IIIT Hyderabad, Gachibowli — 17.4455° N, 78.3489° E, ~0.54 km altitude
 * Epoch  : 2026-12-20
 *
 * The main field changes slowly (here about +32 nT per year in F), so these
 * numbers stay good to well under 0.1 % for the next couple of years.
 * Local rocks, buildings, steel furniture and electronics can shift the field
 * you actually measure by far more than that — that is exactly what the
 * comparison in the RAW panel helps you see.
 *
 * To use the app somewhere else, replace these values with IGRF/WMM values for
 * that place (e.g. NOAA's online magnetic field calculator).
 */
window.REFERENCE_FIELD = {
  site: "IIIT Hyderabad (17.4455°N, 78.3489°E, 0.54 km)",
  model: "IGRF-14",
  epoch: "2026-12-20",
  F_nT: 43426.4,      // total intensity
  H_nT: 39444.5,      // horizontal intensity
  X_nT: 39443.3,      // north component
  Y_nT: -312.4,       // east component
  Z_nT: 18165.3,      // vertical component, positive DOWN
  incl_deg: 24.73,    // inclination (dip), positive = field points down
  decl_deg: -0.45     // declination, negative = west of true north
};
