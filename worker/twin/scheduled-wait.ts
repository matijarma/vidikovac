import { type ExpectedBoardingOccurrence } from '../../shared/motion/arrival-opportunities';

type Evidence = Pick<ExpectedBoardingOccurrence, 'eventId' | 'observedService' | 'trustedActiveTripNoService' | 'genericCanceled'> & {
  /** Only explicit, linked no-pickup/non-revenue evidence can exclude a run. */
  ineligible?: boolean;
};
