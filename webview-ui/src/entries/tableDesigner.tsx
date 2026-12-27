import { render } from 'solid-js/web';
import '../styles/theme.css';
import '../styles/grid.css';
import { TableDesigner } from '../views/TableDesigner.js';

const root = document.getElementById('app');
if (root) {
  render(() => <TableDesigner />, root);
}
