if (location.pathname !== '/') { try { history.replaceState(null, '', '/' + location.hash); } catch (e) {} }
