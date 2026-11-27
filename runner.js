const ui = Object.fromEntries(
  ['distance', 'duration', 'pace', 'start', 'finish', 'status', 'weather', 'empty', 'records',
    'localWeather', 'refreshWeather', 'accountForm', 'accountControls', 'signedOut', 'signedIn',
    'username', 'password', 'accountName', 'accountStatus', 'logout', 'deleteAccount',
    'appNav', 'account-title', 'accountPage', 'weatherPage', 'runPage', 'historyPage',
    'goal', 'goalStatus', 'goalText', 'goalProgress', 'pause', 'weekly', 'weatherFilter', 'weatherSummary',
    'forecast', 'forecastStatus', 'paceGoal', 'paceAlert', 'personalBest']
    .map(id => [id, document.getElementById(id)])
);
const storageKey = 'running-log-v1';
const accountKey = 'running-accounts-v1';
let active = null;
let records = [];
let account = null;
let routeMap = null;
const pages = {
  weather: ui.weatherPage,
  run: ui.runPage,
  history: ui.historyPage,
  account: ui.accountPage
};

function renderPage() {
  const requested = window.location.hash.slice(1);
  const page = !account ? 'account' : Object.hasOwn(pages, requested) ? requested : 'weather';
  ui.appNav.hidden = !account;
  for (const [name, section] of Object.entries(pages)) section.hidden = name !== page;
  for (const link of ui.appNav.querySelectorAll('a')) {
    if (link.hash === '#' + page) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  if (page === 'history') renderRecords();
  else closeRouteMap();
}

window.addEventListener('hashchange', renderPage);

try {
  records = JSON.parse(localStorage.getItem(storageKey) || '[]');
  if (!Array.isArray(records)) records = [];
} catch {
  ui.status.textContent = '저장된 기록을 열 수 없어요. 위치 권한을 허용하면 측정을 시작할 수 있어요.';
}

async function passwordHash(password, salt) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({
    name: 'PBKDF2', salt: encoder.encode(salt), iterations: 600000, hash: 'SHA-256'
  }, key, 256);
  return Array.from(new Uint8Array(bits), byte => byte.toString(16).padStart(2, '0')).join('');
}

function readAccounts() {
  return JSON.parse(localStorage.getItem(accountKey) || '[]');
}

function showAccount(nextAccount) {
  const nextRecords = nextAccount
    ? nextAccount.records : JSON.parse(localStorage.getItem(storageKey) || '[]');
  account = nextAccount;
  records = Array.isArray(nextRecords) ? nextRecords : [];
  ui.signedOut.hidden = Boolean(account);
  ui.signedIn.hidden = !account;
  ui.accountName.textContent = account ? account.name + ' 님' : '';
  ui['account-title'].textContent = account ? '내 계정' : '로그인';
  ui.accountForm.reset();
  ui.weatherFilter.value = 'all';
  if (!account) {
    paint({ meters: 0 }, 0);
    ui.weather.hidden = true;
    ui.paceAlert.textContent = '';
    ui.status.textContent = '휴대폰에서 위치를 허용하고 화면을 켜 둔 채 달려보세요.';
  }
  renderRecords();
  window.history.replaceState(null, '', account ? '#weather' : '#login');
  renderPage();
}

ui.accountForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (ui.accountControls.disabled || account) return;
  const signup = event.submitter?.value === 'signup';
  const name = ui.username.value.toLowerCase();
  const password = ui.password.value;
  const passwordLength = Array.from(password).length;
  if (signup && (passwordLength < 4 || passwordLength > 10)) {
    ui.accountStatus.textContent = '새 비밀번호는 4~10자로 입력해 주세요.';
    return;
  }
  if (!window.isSecureContext || !globalThis.crypto?.subtle) {
    ui.accountStatus.textContent = '계정 기능을 사용하려면 HTTPS 또는 localhost에서 열어 주세요.';
    return;
  }
  ui.accountControls.disabled = true;
  ui.start.disabled = true;
  try {
    const existing = readAccounts().find(entry => entry.name === name);
    if (signup && existing) {
      ui.accountStatus.textContent = '이미 사용 중인 아이디예요.';
      return;
    }
    if (signup) {
      const salt = crypto.randomUUID();
      const hash = await passwordHash(password, salt);
      const accounts = readAccounts();
      if (accounts.some(entry => entry.name === name)) {
        ui.accountStatus.textContent = '이미 사용 중인 아이디예요.';
        return;
      }
      const created = { name, salt, hash, records: [] };
      localStorage.setItem(accountKey, JSON.stringify([...accounts, created]));
      showAccount(created);
      ui.accountStatus.textContent = '가입하고 로그인했어요.';
    } else if (existing && await passwordHash(password, existing.salt) === existing.hash) {
      const current = readAccounts().find(entry => entry.name === name && entry.hash === existing.hash);
      if (!current) {
        ui.accountStatus.textContent = '계정을 찾을 수 없어요.';
        return;
      }
      showAccount(current);
      ui.accountStatus.textContent = '로그인했어요.';
    } else {
      ui.accountStatus.textContent = '아이디 또는 비밀번호를 확인해 주세요.';
    }
  } catch {
    ui.accountStatus.textContent = '계정 정보를 처리할 수 없어요. 브라우저 저장 설정을 확인해 주세요.';
  } finally {
    ui.password.value = '';
    ui.accountControls.disabled = false;
    ui.start.disabled = false;
  }
});

ui.logout.addEventListener('click', () => {
  try {
    showAccount(null);
    ui.accountStatus.textContent = '로그아웃했어요.';
  } catch {
    ui.accountStatus.textContent = '비회원 기록을 불러올 수 없어요.';
  }
});

ui.deleteAccount.addEventListener('click', () => {
  if (!account || !window.confirm('이 계정과 계정에 저장된 모든 러닝 기록을 삭제할까요?')) return;
  try {
    const accounts = readAccounts().filter(entry => entry.salt !== account.salt);
    localStorage.setItem(accountKey, JSON.stringify(accounts));
    showAccount(null);
    ui.accountStatus.textContent = '계정과 러닝 기록을 삭제했어요.';
  } catch {
    ui.accountStatus.textContent = '브라우저 저장소를 확인해 주세요.';
  }
});

function durationText(seconds) {
  const minutes = Math.floor(seconds / 60);
  return String(minutes).padStart(2, '0') + ':' + String(seconds % 60).padStart(2, '0');
}

function paceText(seconds, meters) {
  return meters >= 20 ? durationText(Math.round(seconds * 1000 / meters)) : '—';
}

function distanceBetween(a, b) {
  const radians = Math.PI / 180;
  const latitude = (b.latitude - a.latitude) * radians;
  const longitude = (b.longitude - a.longitude) * radians;
  const h = Math.sin(latitude / 2) ** 2
    + Math.cos(a.latitude * radians) * Math.cos(b.latitude * radians) * Math.sin(longitude / 2) ** 2;
  return 12742000 * Math.asin(Math.sqrt(Math.min(1, h)));
}

function weatherText(weather) {
  if (!weather) return '날씨 정보 없음';
  const code = weather.code;
  const label = code === 0 ? '맑음'
    : code <= 3 ? '구름'
    : code === 45 || code === 48 ? '안개'
    : (code >= 71 && code <= 77) || code === 85 || code === 86 ? '눈'
    : code >= 95 ? '뇌우' : '비';
  const values = [weather.temperature + '°C', label];
  if (Number.isFinite(weather.humidity)) values.push('습도 ' + weather.humidity + '%');
  if (Number.isFinite(weather.wind)) values.push('풍속 ' + weather.wind + ' km/h');
  return values.join(' · ');
}

async function getWeather(coords, includeForecast = false) {
  const params = new URLSearchParams({
    latitude: coords.latitude.toFixed(3),
    longitude: coords.longitude.toFixed(3),
    current: 'temperature_2m,weather_code,relative_humidity_2m,wind_speed_10m'
  });
  if (includeForecast) {
    params.set('hourly', 'temperature_2m,precipitation_probability,wind_speed_10m');
    params.set('forecast_hours', '3');
    params.set('timeformat', 'unixtime');
    params.set('timezone', 'auto');
  }
  try {
    const response = await fetch('https://api.open-meteo.com/v1/forecast?' + params, {
      signal: AbortSignal.timeout(6000)
    });
    if (!response.ok) return null;
    const { current, hourly, utc_offset_seconds: offset } = await response.json();
    const {
      temperature_2m: temperature, weather_code: code,
      relative_humidity_2m: humidity, wind_speed_10m: wind
    } = current;
    if (!Number.isFinite(temperature) || !Number.isInteger(code)) return null;
    const weather = { temperature, code, humidity, wind };
    if (includeForecast && Array.isArray(hourly?.time)) {
      weather.forecast = hourly.time.map((time, index) => ({
        time,
        label: new Date((time + (offset || 0)) * 1000).toISOString().slice(11, 16),
        temperature: hourly.temperature_2m?.[index],
        precipitation: hourly.precipitation_probability?.[index],
        wind: hourly.wind_speed_10m?.[index]
      })).filter(hour => hour.time * 1000 > Date.now()).slice(0, 2);
    }
    return weather;
  } catch {
    return null;
  }
}

function renderForecast(hours = [], message = '시간별 예보를 불러올 수 없어요.') {
  ui.forecast.replaceChildren();
  ui.forecastStatus.textContent = hours.length ? '' : message;
  for (const hour of hours) {
    const item = document.createElement('li');
    const value = (number, unit) => Number.isFinite(number) ? number + unit : '—';
    item.textContent = hour.label + ' · 기온 ' + value(hour.temperature, '°C')
      + ' · 강수확률 ' + value(hour.precipitation, '%') + ' · 풍속 ' + value(hour.wind, ' km/h');
    ui.forecast.append(item);
  }
}

function activeSeconds(run) {
  const end = run.pausedAt ?? performance.now();
  return (end - run.startedAt - run.pausedMs) / 1000;
}

function paint(run, seconds = Math.floor(activeSeconds(run))) {
  ui.distance.textContent = (run.meters / 1000).toFixed(2);
  ui.duration.textContent = durationText(seconds);
  ui.pace.textContent = paceText(seconds, run.meters);
  ui.goalStatus.hidden = !run.goal;
  if (run.goal) {
    ui.goalProgress.max = run.goal;
    ui.goalProgress.value = Math.min(run.goal, run.meters);
    const percent = Math.min(100, Math.floor(run.meters / run.goal * 100));
    ui.goalText.textContent = percent === 100 ? '목표 거리 달성!'
      : percent + '% · 남은 거리 ' + ((run.goal - run.meters) / 1000).toFixed(2) + ' km';
  }
}

function summarize(list) {
  const meters = list.reduce((sum, record) => sum + record.meters, 0);
  const seconds = list.reduce((sum, record) => sum + record.seconds, 0);
  return { meters, seconds, text: list.length + '회 · ' + (meters / 1000).toFixed(2)
    + ' km · ' + durationText(seconds) };
}

function matchesWeather(weather, filter) {
  if (filter === 'all') return true;
  if (!weather) return filter === 'unknown';
  const code = weather.code;
  switch (filter) {
    case 'clear': return code <= 3;
    case 'fog': return code === 45 || code === 48;
    case 'rain': return (code >= 51 && code <= 67) || (code >= 80 && code <= 82) || code >= 95;
    case 'snow': return (code >= 71 && code <= 77) || code === 85 || code === 86;
    case 'hot': return weather.temperature >= 25;
    default: return false;
  }
}

function closeRouteMap() {
  if (!routeMap) return;
  routeMap.map.remove();
  routeMap.container.hidden = true;
  routeMap.button.setAttribute('aria-expanded', 'false');
  routeMap = null;
}

function appendRoute(item, segments) {
  if (!segments?.some(segment => segment.length)) return;
  const button = document.createElement('button');
  const container = document.createElement('div');
  container.className = 'route-map';
  container.hidden = true;
  container.setAttribute('aria-label', '러닝 경로 지도');
  button.textContent = '경로 지도 보기';
  button.setAttribute('aria-expanded', 'false');
  button.addEventListener('click', () => {
    const wasOpen = routeMap?.container === container;
    closeRouteMap();
    if (wasOpen) return;
    if (!window.L) {
      button.textContent = '지도를 불러오지 못했어요';
      return;
    }
    const L = window.L;
    const points = segments.flat();
    container.hidden = false;
    button.setAttribute('aria-expanded', 'true');
    const map = L.map(container);
    routeMap = { map, container, button };
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
    }).addTo(map);
    L.polyline(segments, { color: '#16784d', weight: 5 }).addTo(map);
    L.circleMarker(points[0], { color: '#10803f' }).addTo(map).bindTooltip('출발');
    L.circleMarker(points.at(-1), { color: '#bd372b', radius: 5 }).addTo(map).bindTooltip('도착');
    map.fitBounds(points, { maxZoom: 17, padding: [20, 20] });
  });
  item.append(button, container);
}

function appendMemo(item, record) {
  const details = document.createElement('details');
  const heading = document.createElement('summary');
  const label = document.createElement('label');
  const input = document.createElement('textarea');
  const button = document.createElement('button');
  const status = document.createElement('p');
  heading.textContent = '러닝 메모';
  label.textContent = '컨디션이나 체감 난이도';
  input.maxLength = 300;
  input.rows = 2;
  input.value = record.note || '';
  label.append(input);
  button.textContent = '메모 저장';
  status.setAttribute('role', 'status');
  button.addEventListener('click', () => {
    if (!account) return;
    try {
      const accounts = readAccounts();
      const stored = accounts.find(entry => entry.salt === account.salt);
      const target = stored?.records.find(entry => record.id ? entry.id === record.id
        : entry.date === record.date && entry.meters === record.meters && entry.seconds === record.seconds);
      if (!target) throw new Error('Record missing');
      target.note = input.value.trim();
      localStorage.setItem(accountKey, JSON.stringify(accounts));
      record.note = target.note;
      status.textContent = '메모를 저장했어요.';
    } catch {
      status.textContent = '메모를 저장하지 못했어요.';
    }
  });
  details.append(heading, label, button, status);
  item.append(details);
}

function renderRecords() {
  closeRouteMap();
  let longest = 0;
  let fastest = Infinity;
  for (const record of records) {
    longest = Math.max(longest, record.meters);
    for (const split of record.splits || []) fastest = Math.min(fastest, split);
  }
  ui.personalBest.textContent = '최장 거리 ' + (longest ? (longest / 1000).toFixed(2) + ' km' : '—')
    + ' · 가장 빠른 1km ' + (Number.isFinite(fastest) ? durationText(fastest) : '—');
  const monday = new Date();
  monday.setHours(0, 0, 0, 0);
  monday.setDate(monday.getDate() - (monday.getDay() + 6) % 7);
  const nextMonday = new Date(monday);
  nextMonday.setDate(monday.getDate() + 7);
  ui.weekly.textContent = summarize(records.filter(record => record.date >= +monday && record.date < +nextMonday)).text;
  const filter = ui.weatherFilter.value || 'all';
  const visible = records.filter(record => matchesWeather(record.weather, filter));
  const summary = summarize(visible);
  const total = summarize(records);
  ui.weatherSummary.textContent = summary.text + ' · 평균 페이스 '
    + paceText(summary.seconds, summary.meters) + ' 분/km'
    + (filter === 'all' ? '' : ' (전체 ' + paceText(total.seconds, total.meters) + ' 분/km)');
  ui.empty.hidden = visible.length > 0;
  ui.empty.textContent = records.length ? '선택한 날씨의 기록이 없어요.' : '저장한 러닝이 없어요.';
  ui.records.replaceChildren();
  for (const record of visible) {
    const item = document.createElement('li');
    const details = document.createElement('span');
    item.textContent = new Date(record.date).toLocaleString('ko-KR');
    details.textContent = [
      (record.meters / 1000).toFixed(2) + ' km',
      durationText(record.seconds),
      '평균 페이스 ' + paceText(record.seconds, record.meters) + ' 분/km',
      weatherText(record.weather)
    ].join(' · ');
    item.append(details);
    if (record.goal) {
      const goal = document.createElement('span');
      goal.textContent = '목표 ' + (record.goal / 1000).toFixed(1) + ' km · '
        + (record.meters >= record.goal ? '달성' : Math.floor(record.meters / record.goal * 100) + '%');
      item.append(goal);
    }
    if (record.splits?.length) {
      const splits = document.createElement('details');
      const heading = document.createElement('summary');
      heading.textContent = '1km 구간별 페이스';
      const list = document.createElement('span');
      list.textContent = record.splits.map((seconds, index) =>
        (index + 1) + ' km ' + durationText(seconds)
        + (record.paceGoal ? ' (' + paceDifference(seconds, record.paceGoal) + ')' : '')).join(' · ');
      splits.append(heading, list);
      item.append(splits);
    }
    appendRoute(item, record.route);
    if (account) appendMemo(item, record);
    ui.records.append(item);
  }
}

ui.weatherFilter.addEventListener('change', renderRecords);

function paceDifference(seconds, target) {
  const difference = seconds - target;
  if (!difference) return '목표와 같아요';
  return '목표보다 ' + Math.abs(difference) + '초 ' + (difference < 0 ? '빨라요' : '느려요');
}

function acceptPosition(run, position) {
  if (active !== run || run.pausedAt !== null) return;
  const coords = position.coords;
  const routePoint = [coords.latitude, coords.longitude];
  if (coords.accuracy > 30) {
    ui.status.textContent = 'GPS 정확도가 낮아요. 하늘이 트인 곳에서 신호를 기다려 주세요.';
    return;
  }
  if (!run.last) {
    run.startedAt = performance.now();
    run.date = Date.now();
    run.last = position;
    run.route.push([routePoint]);
    run.sampleSeconds = 0;
    ui.pause.disabled = false;
    run.timer = setInterval(() => paint(run), 1000);
    ui.weather.hidden = false;
    ui.weather.textContent = '출발 지점 날씨를 불러오는 중…';
    run.weather = getWeather(coords).then(weather => {
      if (active === run) ui.weather.textContent = weatherText(weather);
      return weather;
    });
  } else if (run.rebase) {
    run.last = position;
    run.route.push([routePoint]);
    run.sampleSeconds = activeSeconds(run);
    run.rebase = false;
  } else {
    const meters = distanceBetween(run.last.coords, coords);
    const seconds = (position.timestamp - run.last.timestamp) / 1000;
    if (seconds <= 0 || meters < 5) return;
    const currentSeconds = activeSeconds(run);
    if (meters / seconds <= 12) {
      const updated = run.meters + meters;
      while ((run.splits.length + 1) * 1000 <= updated) {
        const fraction = ((run.splits.length + 1) * 1000 - run.meters) / meters;
        const crossing = Math.round(run.sampleSeconds + fraction * (currentSeconds - run.sampleSeconds));
        const split = crossing - run.lastSplitSeconds;
        run.splits.push(split);
        run.lastSplitSeconds = crossing;
        if (run.paceGoal) {
          ui.paceAlert.textContent = run.splits.length + ' km · ' + durationText(split)
            + ' · ' + paceDifference(split, run.paceGoal);
        }
      }
      run.meters = updated;
      run.route.at(-1).push(routePoint);
    } else {
      run.route.push([routePoint]);
    }
    run.sampleSeconds = currentSeconds;
    run.last = position;
  }
  ui.status.textContent = 'GPS로 러닝을 측정하고 있어요.';
  paint(run);
}

function stopTracking(run) {
  active = null;
  navigator.geolocation.clearWatch(run.watch);
  clearInterval(run.timer);
  ui.finish.disabled = true;
  ui.pause.disabled = true;
  ui.pause.textContent = '일시정지';
  ui.goal.disabled = false;
  ui.paceGoal.disabled = false;
}

ui.refreshWeather.addEventListener('click', () => {
  if (!window.isSecureContext || !navigator.geolocation) {
    ui.localWeather.textContent = '현재 위치를 확인하려면 HTTPS 주소 또는 localhost에서 열어 주세요.';
    return;
  }
  ui.refreshWeather.disabled = true;
  renderForecast([], '시간별 예보를 불러오는 중이에요.');
  ui.localWeather.textContent = '현재 위치를 확인하고 있어요.';
  navigator.geolocation.getCurrentPosition(async ({ coords }) => {
    ui.localWeather.textContent = '현재 위치의 날씨를 불러오는 중이에요.';
    const weather = await getWeather(coords, true);
    ui.localWeather.textContent = weather
      ? weatherText(weather) : '날씨를 불러올 수 없어요. 인터넷 연결을 확인하고 다시 시도해 주세요.';
    renderForecast(weather?.forecast);
    ui.refreshWeather.textContent = '현재 위치 날씨 새로고침';
    ui.refreshWeather.disabled = false;
  }, error => {
    renderForecast([], '위치를 확인하면 예보를 볼 수 있어요.');
    ui.localWeather.textContent = error.code === 1
      ? '브라우저에서 위치 권한을 허용한 뒤 다시 시도해 주세요.'
      : '현재 위치를 확인할 수 없어요. 휴대폰 위치 설정을 확인해 주세요.';
    ui.refreshWeather.disabled = false;
  }, { timeout: 10000, maximumAge: 0 });
});

ui.start.addEventListener('click', () => {
  if (!account) return;
  if (!window.isSecureContext || !navigator.geolocation) {
    ui.status.textContent = '위치 측정은 휴대폰의 HTTPS 페이지 또는 localhost에서 열어 주세요.';
    return;
  }
  if (!ui.goal.reportValidity()) return;
  if (!ui.paceGoal.reportValidity()) return;
  const [minutes, seconds] = ui.paceGoal.value.split(':').map(Number);
  const paceGoal = minutes * 60 + seconds;
  if (ui.paceGoal.value && !paceGoal) {
    ui.paceAlert.textContent = '목표 페이스는 0:00보다 커야 해요.';
    return;
  }
  const run = {
    meters: 0, last: null, goal: Number(ui.goal.value) * 1000,
    splits: [], lastSplitSeconds: 0, pausedAt: null, pausedMs: 0, rebase: false,
    paceGoal: paceGoal || 0, route: []
  };
  active = run;
  ui.goal.disabled = true;
  ui.paceGoal.disabled = true;
  ui.paceAlert.textContent = '';
  ui.accountControls.disabled = true;
  ui.start.disabled = true;
  ui.finish.disabled = false;
  ui.weather.hidden = true;
  paint(run, 0);
  ui.status.textContent = 'GPS 신호를 기다리는 중이에요.';
  run.watch = navigator.geolocation.watchPosition(
    position => acceptPosition(run, position),
    error => {
      if (active !== run || run.pausedAt !== null) return;
      if (error.code === 1 && !run.last) {
        stopTracking(run);
        ui.accountControls.disabled = false;
        ui.start.disabled = false;
        ui.status.textContent = '브라우저에서 위치 권한을 허용한 뒤 다시 시작해 주세요.';
      } else {
        ui.status.textContent = '위치 신호를 받지 못했어요. 실외에서 위치 설정을 확인해 주세요.';
      }
    },
    { enableHighAccuracy: true, maximumAge: 0, timeout: 15000 }
  );
});

ui.pause.addEventListener('click', () => {
  const run = active;
  if (!run?.last) return;
  if (run.pausedAt === null) {
    run.pausedAt = performance.now();
    ui.pause.textContent = '재개';
    ui.status.textContent = '일시정지 중이에요.';
  } else {
    run.pausedMs += performance.now() - run.pausedAt;
    run.pausedAt = null;
    run.rebase = true;
    ui.pause.textContent = '일시정지';
    ui.status.textContent = '재개 위치를 확인하고 있어요.';
  }
  paint(run);
});

ui.finish.addEventListener('click', async () => {
  const run = active;
  if (!run) return;
  stopTracking(run);
  if (!run.last) {
    ui.status.textContent = 'GPS 연결을 기다리던 러닝을 취소했어요.';
    ui.accountControls.disabled = false;
    ui.start.disabled = false;
    return;
  }
  const seconds = Math.floor(activeSeconds(run));
  paint(run, seconds);
  ui.status.textContent = '러닝 기록을 저장하는 중이에요.';
  const weather = await run.weather;
  const record = {
    id: crypto.randomUUID(), date: run.date, meters: run.meters, seconds, weather,
    goal: run.goal, splits: run.splits, paceGoal: run.paceGoal, route: run.route
  };
  let updated = [record, ...records];
  ui.weather.textContent = weatherText(weather);
  try {
    if (account) {
      const accounts = readAccounts();
      const stored = accounts.find(entry => entry.salt === account.salt);
      if (!stored) throw new Error('Account removed');
      updated = [record, ...stored.records];
      stored.records = updated;
      localStorage.setItem(accountKey, JSON.stringify(accounts));
    } else {
      localStorage.setItem(storageKey, JSON.stringify(updated));
    }
    records = updated;
    renderRecords();
    ui.status.textContent = '러닝 기록을 이 브라우저에 저장했어요.';
  } catch {
    records = updated;
    renderRecords();
    ui.status.textContent = '이 브라우저에서 저장할 수 없어요. 이 페이지에서는 기록을 확인할 수 있어요.';
  }
  ui.start.disabled = false;
  ui.accountControls.disabled = false;
});

renderRecords();
renderPage();
