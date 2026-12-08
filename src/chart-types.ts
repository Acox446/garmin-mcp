export type HrvChart = {
  chart: "hrv";
  start_date: string;
  end_date: string;
  nights: {
    date: string;
    last_night_avg_ms: number | null;
    rolling_7_night_mean_ms: number | null;
    balanced_from_ms: number | null;
    balanced_to_ms: number | null;
  }[];
};

export type TrainingLoadChart = {
  chart: "training_load";
  start_date: string;
  end_date: string;
  history_start: string;
  days: { date: string; load: number; fitness_ctl: number; fatigue_atl: number; form_tsb: number }[];
};

export type HrZonesChart = {
  chart: "hr_zones";
  start_date: string;
  end_date: string;
  weeks: { week_start: string; days_in_range: number; zone_minutes: number[] }[];
};

export type ChartData = HrvChart | TrainingLoadChart | HrZonesChart;
