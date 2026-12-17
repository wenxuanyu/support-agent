// Types shared by client and server. Single source for API shapes.
export interface HealthResponse {
  status: 'ok';
  time: string;
}

export interface ApiError {
  error: { code: string; message: string };
}
