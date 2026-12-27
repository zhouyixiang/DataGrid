import { render } from 'solid-js/web';
import '../styles/theme.css';
import '../styles/grid.css';
import { TableEditor } from '../views/TableEditor.js';

const root = document.getElementById('app');
if (root) {
  render(() => <TableEditor />, root);
}
