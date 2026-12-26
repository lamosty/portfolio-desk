try {
  const theme = new URLSearchParams(location.search).get('theme') ?? localStorage.getItem('oml-theme');
  if (theme === 'light' || theme === 'dark') document.documentElement.dataset.theme = theme;
} catch { /* OS theme remains available when storage is blocked. */ }
