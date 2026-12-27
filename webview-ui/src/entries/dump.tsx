import { render } from 'solid-js/web';
import '../styles/theme.css';
import '../styles/grid.css';
import { DumpDialog } from '../views/DumpDialog.js';

const root = document.getElementById('app');
if (root) {
  render(() => <DumpDialog />, root);
}
