/**
 * MAG-SENTINEL RM3100 — Indian State & Regional Soil Magnetic Baseline Database
 * Sources:
 *  - ICAR-NBSS&LUP Soil Map of India & GSI Crustal/Pedogenic Susceptibility Data
 *  - IGRF (International Geomagnetic Reference Field) across Indian latitudes
 *
 * Magnetostatic Soil Clutter Formula:
 *  dB_soil (nT) ~= 0.5 * chi_v (SI) * B_IGRF (nT) * terrain_roughness
 */

const INDIA_SOIL_PROFILES = {
  auto_indoor: {
    id: "auto_indoor",
    shortLabel: "SOIL: LAB / AUTO GUARD",
    name: "Lab / Default (Human & Room Guard)",
    states: "Indoor Lab / General Field Testing",
    soilType: "Neutral Reference + Indoor Steel Compensation",
    chi_v_1e5_SI: 40,
    igrfTotalUT: 45.5,
    igrfInclDeg: 35.0,
    soilClutterNT: 30,
    thresholdUT: 0.25,
    weakWatchUT: 0.11,
    cfarSigmaMult: 5.0,
    baselineAlpha: 0.008,
    cycleCount: 400
  },
  rajasthan_thar: {
    id: "rajasthan_thar",
    shortLabel: "SOIL: RAJASTHAN DESERT (8 nT)",
    name: "Rajasthan / Kutch — Thar Desert Sand",
    states: "Rajasthan (Jaisalmer, Barmer, Bikaner), North Gujarat",
    soilType: "Arid Aeolian Quartz Sand (Lowest Magnetic Clutter)",
    chi_v_1e5_SI: 8,
    igrfTotalUT: 47.6,
    igrfInclDeg: 41.5,
    soilClutterNT: 8,
    thresholdUT: 0.12,
    weakWatchUT: 0.055,
    cfarSigmaMult: 4.2,
    baselineAlpha: 0.005,
    cycleCount: 400
  },
  punjab_gangetic: {
    id: "punjab_gangetic",
    shortLabel: "SOIL: PUNJAB/UP ALLUVIAL (18 nT)",
    name: "Punjab / UP / Bihar — Alluvial Plains",
    states: "Punjab, Haryana, Delhi, UP, Bihar, WB, Assam",
    soilType: "Indo-Gangetic Alluvial Loam / Silt (Low Susceptibility)",
    chi_v_1e5_SI: 35,
    igrfTotalUT: 48.8,
    igrfInclDeg: 44.0,
    soilClutterNT: 18,
    thresholdUT: 0.20,
    weakWatchUT: 0.09,
    cfarSigmaMult: 4.8,
    baselineAlpha: 0.007,
    cycleCount: 400
  },
  jk_ladakh_himalaya: {
    id: "jk_ladakh_himalaya",
    shortLabel: "SOIL: J&K / LADAKH MOUNTAIN (35 nT)",
    name: "J&K / Ladakh / Arunachal — Mountain Scree",
    states: "J&K, Ladakh, HP, Uttarakhand, Sikkim, Arunachal",
    soilType: "Glacial / Granitic-Metamorphic Scree & Karewa Silt",
    chi_v_1e5_SI: 85,
    igrfTotalUT: 51.8,
    igrfInclDeg: 51.5,
    soilClutterNT: 35,
    thresholdUT: 0.26,
    weakWatchUT: 0.12,
    cfarSigmaMult: 5.2,
    baselineAlpha: 0.009,
    cycleCount: 400
  },
  maharashtra_deccan: {
    id: "maharashtra_deccan",
    shortLabel: "SOIL: MAHARASHTRA/MP BLACK (165 nT)",
    name: "Maharashtra / MP / Gujarat — Black Cotton (Deccan)",
    states: "Maharashtra, MP, Saurashtra, Telangana, N. Karnataka",
    soilType: "Deccan Trap Basalt Regur Soil (High Titanomagnetite!)",
    chi_v_1e5_SI: 650,
    igrfTotalUT: 44.4,
    igrfInclDeg: 28.5,
    soilClutterNT: 165,
    thresholdUT: 0.55,
    weakWatchUT: 0.24,
    cfarSigmaMult: 6.5,
    baselineAlpha: 0.016,
    cycleCount: 200
  },
  odisha_chhattisgarh_laterite: {
    id: "odisha_chhattisgarh_laterite",
    shortLabel: "SOIL: ODISHA/CG RED LATERITE (80 nT)",
    name: "Odisha / Chhattisgarh / Jharkhand — Red & Laterite",
    states: "Odisha, Chhattisgarh, Jharkhand, Meghalaya",
    soilType: "Ferruginous Red & Lateritic Soil (Hematite/Maghemite)",
    chi_v_1e5_SI: 240,
    igrfTotalUT: 45.8,
    igrfInclDeg: 32.0,
    soilClutterNT: 80,
    thresholdUT: 0.38,
    weakWatchUT: 0.17,
    cfarSigmaMult: 5.8,
    baselineAlpha: 0.013,
    cycleCount: 400
  },
  south_red_gneiss: {
    id: "south_red_gneiss",
    shortLabel: "SOIL: KA / TN / AP RED LOAM (42 nT)",
    name: "Karnataka / Tamil Nadu / AP — Peninsular Red Soil",
    states: "South Karnataka, Tamil Nadu, Andhra Pradesh",
    soilType: "Crystalline Gneissic Red Sandy Loam",
    chi_v_1e5_SI: 120,
    igrfTotalUT: 41.2,
    igrfInclDeg: 11.5,
    soilClutterNT: 42,
    thresholdUT: 0.28,
    weakWatchUT: 0.13,
    cfarSigmaMult: 5.2,
    baselineAlpha: 0.010,
    cycleCount: 400
  },
  kerala_coastal_placer: {
    id: "kerala_coastal_placer",
    shortLabel: "SOIL: KERALA LATERITE/PLACER (120 nT)",
    name: "Kerala / Coastal TN — Laterite & Black Sand",
    states: "Kerala, Coastal Tamil Nadu, Konkan Coast",
    soilType: "Laterite & Heavy-Mineral Placer Sand (Ilmenite/Magnetite)",
    chi_v_1e5_SI: 420,
    igrfTotalUT: 40.5,
    igrfInclDeg: 6.5,
    soilClutterNT: 120,
    thresholdUT: 0.46,
    weakWatchUT: 0.20,
    cfarSigmaMult: 6.2,
    baselineAlpha: 0.015,
    cycleCount: 200
  },
  coastal_saline: {
    id: "coastal_saline",
    shortLabel: "SOIL: KUTCH/COASTAL SALINE (15 nT)",
    name: "Coastal Saline / Marshy (Rann of Kutch / Sundarbans)",
    states: "Rann of Kutch, Sundarbans, Coastal AP, Andaman",
    soilType: "Saline Wet Clay/Sand (EMI-Hostile, Magnetometer-Clean!)",
    chi_v_1e5_SI: 28,
    igrfTotalUT: 45.0,
    igrfInclDeg: 30.0,
    soilClutterNT: 15,
    thresholdUT: 0.18,
    weakWatchUT: 0.08,
    cfarSigmaMult: 4.6,
    baselineAlpha: 0.007,
    cycleCount: 400
  }
};

window.INDIA_SOIL_PROFILES = INDIA_SOIL_PROFILES;
