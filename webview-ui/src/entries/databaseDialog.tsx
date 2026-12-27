import { render } from 'solid-js/web';
import '../styles/theme.css';
import '../styles/grid.css';
import { DatabaseDialog } from '../views/DatabaseDialog.js';

const root = document.getElementById('app');
if (root) {
  render(() => <DatabaseDialog />, root);
}
