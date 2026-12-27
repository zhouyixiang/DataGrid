import { render } from 'solid-js/web';
import '../styles/theme.css';
import '../styles/grid.css';
import { ResultsPanel } from '../views/ResultsPanel.js';

const root = document.getElementById('app');
if (root) {
  render(() => <ResultsPanel />, root);
}
