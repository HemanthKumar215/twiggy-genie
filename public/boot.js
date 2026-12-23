// Runs before the page paints: someone already signed in goes straight to the app, without the
// landing page flashing by. (A separate file because the CSP allows no inline scripts.)
if (localStorage.getItem('twiggy_token')) document.documentElement.classList.add('has-token');
